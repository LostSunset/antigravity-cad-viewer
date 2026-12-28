#!/usr/bin/env node
/**
 * Antigravity 2.0 CAD Viewer Sidecar Server
 *
 * - Listens strictly on 127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT}
 * - Serves /_ag_cad/ui.html (and top-level / or /<doc_id> HTML navigations) by directly
 *   embedding the local text-to-cad SPA in the top-level sidecar document (ZERO nested
 *   <iframe>, avoiding Antigravity sidecar gateway framing/CSP blocks), alongside a
 *   Shadow-DOM switcher bar (/_ag_cad/shell.js) and live SSE updates (/_ag_cad/events).
 * - Automatically attaches Antigravity's X-Sidecar-Token on same-origin fetch() calls
 *   and preserves the sidecar UI token across model switches.
 * - Reverse-proxies all engine routes (/assets/*, /api/*, WebSockets) transparently to
 *   the local text-to-cad engine with automatic Bearer authentication, unlimited stream
 *   timeouts for 700MB+ CAD files, and dynamic port recovery.
 */

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES,
  ensureEngine,
  fetchEngineDocument,
  fetchEngineRecents,
  invalidateEngineCache,
  isUuid,
  openCadTarget,
  readState,
  recordDocumentInState,
  writeServerInfo,
  writeState,
} from "./lib/cad_engine.mjs";

const BIND_HOST = "127.0.0.1";
const PORT = Number.parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.CAD_SIDECAR_PORT || "0",
  10,
);
const UI_TOKEN = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || null;
const MAX_RETRYABLE_BODY_BYTES = 64 * 1024;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const sseClients = new Set();
const MAX_SSE_CLIENTS = 2;
let navSeq = 0;
let lastNavEvent = null;
const diagLog = [];
const MAX_DIAG_ENTRIES = 120;
const assetJsCache = new Map();
const MAX_ASSET_CACHE_ENTRIES = 120;
const HASHED_ASSET_RE = /-[A-Za-z0-9_-]{6,}\.(?:m?js|css|wasm)$/i;
const VERSION_POLL_PATH_RE = /^\/api\/v1\/documents\/[^/]+\/version$/i;

function recordDiag(entry) {
  diagLog.push({ ts: new Date().toISOString(), ...entry });
  if (diagLog.length > MAX_DIAG_ENTRIES) {
    diagLog.splice(0, diagLog.length - MAX_DIAG_ENTRIES);
  }
}

function getCachedAssetJs(key) {
  if (!assetJsCache.has(key)) return null;
  const val = assetJsCache.get(key);
  assetJsCache.delete(key);
  assetJsCache.set(key, val);
  return val;
}

function setCachedAssetJs(key, val) {
  if (assetJsCache.has(key)) assetJsCache.delete(key);
  assetJsCache.set(key, val);
  if (assetJsCache.size > MAX_ASSET_CACHE_ENTRIES) {
    const oldest = assetJsCache.keys().next().value;
    assetJsCache.delete(oldest);
  }
}

function clampVersionPollWait(rawUrl, maxWaitSec = 2) {
  try {
    const parsed = new URL(rawUrl, `http://${BIND_HOST}`);
    if (!VERSION_POLL_PATH_RE.test(parsed.pathname)) return rawUrl;
    const waitRaw = parsed.searchParams.get("wait");
    if (waitRaw !== null) {
      const n = Number(waitRaw);
      if (Number.isFinite(n) && n > maxWaitSec) {
        parsed.searchParams.set("wait", String(maxWaitSec));
        return parsed.pathname + parsed.search;
      }
    }
  } catch {
    // keep original
  }
  return rawUrl;
}

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 && LOOPBACK_HOSTS.has(raw.slice(1, end));
  }
  const idx = raw.lastIndexOf(":");
  const name = idx > 0 && /^\d+$/.test(raw.slice(idx + 1)) ? raw.slice(0, idx) : raw;
  return LOOPBACK_HOSTS.has(name);
}

function broadcastEvent(event) {
  if (event && event.type === "navigate") {
    navSeq += 1;
    lastNavEvent = {
      seq: navSeq,
      docId: event.docId ?? null,
      title: event.title ?? null,
      filePath: event.filePath ?? null,
      ts: new Date().toISOString(),
    };
  }
  const payload = `data: ${JSON.stringify({ ...event, seq: navSeq })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf-8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function findPreloadJs() {
  const candidates = [
    path.join(os.homedir(), ".gemini", "config", "node_modules", "sidecar_sdk", "preload.js"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, "utf-8");
      }
    } catch {
      // ignore
    }
  }
  return "// Antigravity CAD Viewer preload fallback\n";
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function appendTokenToUrl(rawUrl, token) {
  if (!token) return rawUrl;
  const hashIdx = rawUrl.indexOf("#");
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}token=${encodeURIComponent(token)}${hash}`;
}

function appendTokenToHtmlAttrs(html, token) {
  if (!token) return html;
  return html.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (match, attr, quote, urlPath) => {
    if (urlPath.startsWith("//")) return match;
    return `${attr}=${quote}${appendTokenToUrl(urlPath, token)}${quote}`;
  });
}

function rewriteJsRelativeImportsWithToken(jsText, token) {
  if (!token) return jsText;
  const encoded = encodeURIComponent(token);
  return jsText.replace(
    /(["'`])(\.\/[A-Za-z0-9_.-]+\.(?:js|css|mjs|wasm))\1/g,
    (_, quote, relPath) => `${quote}${relPath}?token=${encoded}${quote}`,
  );
}

function stripSidecarTokenFromUpstreamUrl(rawUrl, knownTokens) {
  if (!rawUrl || !rawUrl.includes("token=")) return rawUrl;
  try {
    const parsed = new URL(rawUrl, `http://${BIND_HOST}`);
    const tok = parsed.searchParams.get("token");
    if (tok && knownTokens.has(tok)) {
      parsed.searchParams.delete("token");
      return parsed.pathname + (parsed.search || "");
    }
  } catch {
    // keep original
  }
  return rawUrl;
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token, x-cad-viewer, Authorization");
}

function buildPreBootHeadSnippet(boot) {
  const bootJson = safeInlineJson(boot);
  return `
<script src="/preload.js"></script>
<style id="ag-cad-layout-style">
  :root { --ag-cad-offset: 36px; }
  #root > .fixed.inset-0 {
    top: var(--ag-cad-offset, 36px) !important;
    height: calc(100% - var(--ag-cad-offset, 36px)) !important;
  }
</style>
<script>
(function () {
  var boot = ${bootJson};
  window.__AG_CAD_BOOT__ = boot;

  // Capture Antigravity sidecar UI token BEFORE text-to-cad can rewrite location.search with its own link token.
  var TOKEN_KEY = "__ag_cad_sidecar_token__";
  var agToken = null;
  try {
    var injected = typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === "object" && window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (injected && typeof injected.token === "string" && injected.token) {
      agToken = injected.token;
    }
  } catch {}
  if (!agToken) {
    try {
      var rawSearch = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === "string" && window.__ANTIGRAVITY_SIDECAR_SEARCH__
        ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
        : window.location.search || "";
      var s = rawSearch && rawSearch.charAt(0) !== "?" ? "?" + rawSearch : rawSearch;
      var qToken = new URLSearchParams(s).get("token");
      // Ignore text-to-cad link tokens ("<digits>.<mac>") if stored in URL after SPA rewrite.
      if (qToken && !/^\\d+\\.[A-Za-z0-9_-]+$/.test(qToken)) {
        agToken = qToken;
      }
    } catch {}
  }
  try {
    if (agToken) {
      window.sessionStorage.setItem(TOKEN_KEY, agToken);
    } else {
      agToken = window.sessionStorage.getItem(TOKEN_KEY) || null;
    }
  } catch {}
  window.__AG_CAD_SIDECAR_TOKEN__ = agToken;

  // Wrap same-origin fetch() to:
  // 1) Forward X-Sidecar-Token + ?token= so Antigravity's plugin:// gateway authorizes all calls.
  // 2) Prevent HTTP/1.1 6-connection-pool starvation when multiple CAD Viewer tabs are open:
  //    pause /api/v1/documents/<id>/version long-polls while the tab is hidden, and convert
  //    25s blocking long-polls into gentle non-blocking checks (wait=0 + 2.5s client delay)
  //    so background/multiple tabs NEVER starve the browser's 6 sockets per origin.
  if (typeof window.fetch === "function") {
    var nativeFetch = window.fetch.bind(window);
    var versionPollRe = new RegExp("^/api/v1/documents/[^/]+/version$", "i");
    var lastVersionPollAt = 0;

    function waitWithAbort(ms, signal) {
      return new Promise(function (resolve, reject) {
        if (signal && signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        var timer = setTimeout(function () {
          cleanup();
          resolve();
        }, ms);
        function onAbort() {
          clearTimeout(timer);
          cleanup();
          reject(new DOMException("Aborted", "AbortError"));
        }
        function cleanup() {
          if (signal) signal.removeEventListener("abort", onAbort);
        }
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    function isTabRenderedVisible() {
      if (document.hidden) return false;
      try {
        var r = document.documentElement && document.documentElement.getBoundingClientRect();
        if (r && r.width === 0 && r.height === 0) return false;
      } catch {}
      return true;
    }

    function waitUntilVisible(signal) {
      if (isTabRenderedVisible()) return Promise.resolve();
      return new Promise(function (resolve, reject) {
        if (signal && signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        var pollVis = setInterval(function () {
          if (isTabRenderedVisible()) {
            cleanup();
            resolve();
          }
        }, 1000);
        function onVis() {
          if (isTabRenderedVisible()) {
            cleanup();
            resolve();
          }
        }
        function onAbort() {
          cleanup();
          reject(new DOMException("Aborted", "AbortError"));
        }
        function cleanup() {
          clearInterval(pollVis);
          document.removeEventListener("visibilitychange", onVis);
          window.removeEventListener("resize", onVis);
          if (signal) signal.removeEventListener("abort", onAbort);
        }
        document.addEventListener("visibilitychange", onVis);
        window.addEventListener("resize", onVis);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    window.fetch = function (input, init) {
      try {
        var rawUrl = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : "");
        var resolved = new URL(rawUrl, window.location.href);
        if (resolved.origin === window.location.origin) {
          var isVersionPoll = versionPollRe.test(resolved.pathname);
          var signal = (init && init.signal) || (typeof input !== "string" && input && input.signal) || undefined;

          if (isVersionPoll) {
            var waitParam = Number(resolved.searchParams.get("wait") || "0");
            if (Number.isFinite(waitParam) && waitParam > 0) {
              resolved.searchParams.set("wait", "0");
            }
          }

          var headers = new Headers((init && init.headers) || (typeof input !== "string" && input && input.headers) || undefined);
          if (agToken) {
            if (!headers.has("X-Sidecar-Token")) {
              headers.set("X-Sidecar-Token", agToken);
            }
            if (!resolved.searchParams.has("token")) {
              resolved.searchParams.set("token", agToken);
            }
          }

          var nextInput = typeof input === "string"
            ? resolved.pathname + resolved.search + resolved.hash
            : new Request(resolved.href, input);
          var nextInit = Object.assign({}, init || {}, { headers: headers });

          if (isVersionPoll) {
            return (async function () {
              await waitUntilVisible(signal);
              var elapsed = Date.now() - lastVersionPollAt;
              if (lastVersionPollAt > 0 && elapsed < 2500) {
                await waitWithAbort(2500 - elapsed, signal);
              }
              await waitUntilVisible(signal);
              lastVersionPollAt = Date.now();
              return nativeFetch(nextInput, nextInit);
            })();
          }

          return nativeFetch(nextInput, nextInit);
        }
      } catch {}
      return nativeFetch(input, init);
    };
  }

  // Synchronously align window.location.pathname to /<docId> (or /) before text-to-cad's router boots.
  try {
    if (boot && typeof boot.targetPath === "string" && window.location.pathname !== boot.targetPath) {
      window.history.replaceState(null, "", boot.targetPath);
    }
  } catch (e) {
    window.__AG_CAD_BOOT_ERR__ = String(e);
  }
})();
</script>`;
}

function injectShellIntoEngineHtml(rawHtml, boot, sidecarToken = null) {
  let html = String(rawHtml);

  // 1. Rewrite relative Vite asset references (./assets/...) to /_ag_cad/assets/...
  //    so they never collide with Antigravity's plugin:// static /assets/* routing
  //    and always proxy cleanly through our sidecar server.
  html = html.replace(/(["'])\.\/assets\//g, "$1/_ag_cad/assets/");

  // 2. Strip `crossorigin` attributes from <script> and <link> tags; under Electron's
  //    custom `plugin://` scheme, `crossorigin` triggers strict CORS rejection without credentials.
  html = html.replace(
    /(<(?:script|link)\b[^>]*?)\s+crossorigin(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi,
    "$1",
  );

  const headSnippet = buildPreBootHeadSnippet(boot);
  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, (match) => `${match}\n${headSnippet}`);
  } else {
    html = `${headSnippet}\n${html}`;
  }

  const shellScriptTag = `\n<script src="/_ag_cad/shell.js"></script>\n`;
  if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, `${shellScriptTag}</body>`);
  } else {
    html += shellScriptTag;
  }

  // 3. Append ?token=<sidecarToken> to all root-relative src/href attributes (matching
  //    Antigravity's official sidecar pattern) so CORS-mode ES module fetches authenticate
  //    through Antigravity's per-sidecar gateway.
  if (sidecarToken) {
    html = appendTokenToHtmlAttrs(html, sidecarToken);
  }

  return html;
}

function renderFallbackUiHtml(boot) {
  const headSnippet = buildPreBootHeadSnippet(boot);
  const errorText = boot.initialError || "無法連線至本機 text-to-cad 引擎，請確認 cad server 狀態後重試。";
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CAD Viewer</title>
  ${headSnippet}
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #0f172a;
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .fallback-wrap {
      position: fixed;
      top: var(--ag-cad-offset, 36px);
      left: 0;
      right: 0;
      bottom: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .fallback-card {
      max-width: 480px;
      padding: 20px 24px;
      border-radius: 10px;
      background: rgba(17, 24, 39, 0.9);
      border: 1px solid rgba(148, 163, 184, 0.25);
      line-height: 1.6;
      font-size: 13px;
    }
    .fallback-card h2 {
      margin: 0 0 8px 0;
      font-size: 15px;
      color: #f87171;
    }
    .fallback-card p {
      margin: 0 0 14px 0;
      color: #cbd5e1;
      word-break: break-word;
    }
    .fallback-btn {
      padding: 6px 14px;
      border-radius: 6px;
      border: 1px solid #38bdf8;
      background: rgba(56, 189, 248, 0.14);
      color: #38bdf8;
      cursor: pointer;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div id="root">
    <div class="fallback-wrap">
      <div class="fallback-card">
        <h2>CAD Viewer 無法連線至本機引擎</h2>
        <p>${String(errorText).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>
        <button class="fallback-btn" onclick="(function(){var sp=new URLSearchParams();var b=window.__AG_CAD_BOOT__||{};if(b.docId)sp.set('doc',b.docId);else sp.set('home','1');if(window.__AG_CAD_SIDECAR_TOKEN__)sp.set('token',window.__AG_CAD_SIDECAR_TOKEN__);window.location.assign('/_ag_cad/ui.html?'+sp.toString());})()">重新連線</button>
      </div>
    </div>
  </div>
  <script src="/_ag_cad/shell.js"></script>
</body>
</html>
`;
}

function renderShellJs() {
  return `/* Antigravity 2.0 CAD Viewer Shadow-DOM Switcher Shell (Zero-Iframe Architecture) */
(function () {
  if (window.__AG_CAD_SHELL_MOUNTED__) return;
  window.__AG_CAD_SHELL_MOUNTED__ = true;

  var LARGE_FILE_THRESHOLD = ${ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES};
  var boot = window.__AG_CAD_BOOT__ || {};
  var agToken = window.__AG_CAD_SIDECAR_TOKEN__ || null;

  var state = boot.state && typeof boot.state === "object"
    ? boot.state
    : { activeDocId: null, history: [] };
  var currentDocId = boot.docId !== undefined ? boot.docId : (state.activeDocId || null);
  var historyItems = Array.isArray(state.history) ? state.history : [];
  var busy = false;

  function buildUiUrl(paramsObj) {
    var sp = new URLSearchParams();
    for (var k in paramsObj) {
      if (paramsObj[k] !== undefined && paramsObj[k] !== null && paramsObj[k] !== "") {
        sp.set(k, String(paramsObj[k]));
      }
    }
    if (agToken) sp.set("token", agToken);
    var q = sp.toString();
    return "/_ag_cad/ui.html" + (q ? "?" + q : "");
  }

  function buildSseUrl() {
    return agToken
      ? "/_ag_cad/events?token=" + encodeURIComponent(agToken)
      : "/_ag_cad/events";
  }

  function formatSizeMb(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
    var mb = bytes / (1024 * 1024);
    return mb >= 100
      ? mb.toFixed(0) + " MB"
      : mb >= 1
        ? mb.toFixed(1) + " MB"
        : Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  function findHistoryItem(docId) {
    if (!docId) return null;
    for (var i = 0; i < historyItems.length; i++) {
      if (historyItems[i] && historyItems[i].docId === docId) return historyItems[i];
    }
    return null;
  }

  function navigateToDoc(docId, opts) {
    var force = Boolean(opts && opts.force);
    var nextId = docId || null;
    if (!force && nextId === currentDocId && window.location.pathname === (nextId ? "/" + encodeURIComponent(nextId) : "/")) {
      return;
    }
    var target = nextId ? buildUiUrl({ doc: nextId }) : buildUiUrl({ home: "1" });
    window.location.assign(target);
  }

  function mountShell() {
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", mountShell, { once: true });
      return;
    }
    if (document.getElementById("ag-cad-shell-host")) return;

    var host = document.createElement("div");
    host.id = "ag-cad-shell-host";
    host.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483000;pointer-events:auto;";
    document.body.appendChild(host);

    var shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<style>' +
      ':host { all: initial; display: block; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 12px; }' +
      '* { box-sizing: border-box; }' +
      '.wrap { --bar-bg: #111827; --bar-border: rgba(148,163,184,0.22); --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8; --btn-bg: rgba(148,163,184,0.12); --btn-hover: rgba(148,163,184,0.22); --input-bg: rgba(15,23,42,0.85); --ok: #34d399; --err: #f87171; color: var(--text); }' +
      '@media (prefers-color-scheme: light) { .wrap { --bar-bg: #ffffff; --bar-border: rgba(15,23,42,0.12); --text: #0f172a; --muted: #64748b; --accent: #0284c7; --btn-bg: rgba(15,23,42,0.06); --btn-hover: rgba(15,23,42,0.12); --input-bg: #f1f5f9; --ok: #059669; --err: #dc2626; } }' +
      '.topbar { display: flex; align-items: center; gap: 6px; height: 36px; padding: 0 8px; background: var(--bar-bg); border-bottom: 1px solid var(--bar-border); user-select: none; }' +
      '.brand { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; color: var(--accent); white-space: nowrap; padding-right: 4px; }' +
      '.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); flex-shrink: 0; }' +
      '.dot.err { background: var(--err); }' +
      'select.doc-select { flex: 1; min-width: 100px; height: 24px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--bar-border); background: var(--input-bg); color: var(--text); font-size: 12px; outline: none; text-overflow: ellipsis; }' +
      'select.doc-select:focus { border-color: var(--accent); }' +
      '.btn { height: 24px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--bar-border); background: var(--btn-bg); color: var(--text); font-size: 11px; cursor: pointer; white-space: nowrap; }' +
      '.btn:hover { background: var(--btn-hover); }' +
      '.btn.primary { border-color: var(--accent); color: var(--accent); }' +
      '.btn:disabled { opacity: 0.55; cursor: wait; }' +
      '.open-bar { display: none; align-items: center; gap: 6px; padding: 6px 8px; background: var(--bar-bg); border-bottom: 1px solid var(--bar-border); }' +
      '.open-bar.visible { display: flex; }' +
      '.open-input { flex: 1; height: 26px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--bar-border); background: var(--input-bg); color: var(--text); font-size: 12px; outline: none; }' +
      '.open-input:focus { border-color: var(--accent); }' +
      '.status-banner { display: none; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; font-size: 12px; background: rgba(248,113,113,0.14); color: var(--err); border-bottom: 1px solid var(--bar-border); }' +
      '.status-banner.info { background: rgba(56,189,248,0.14); color: var(--accent); }' +
      '.status-banner.visible { display: flex; }' +
      '.status-dismiss { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 13px; line-height: 1; padding: 0 2px; opacity: 0.75; }' +
      '.status-dismiss:hover { opacity: 1; }' +
      '</style>' +
      '<div class="wrap">' +
      '  <div class="topbar">' +
      '    <span class="brand" title="text-to-cad local engine">' +
      '      <span id="status-dot" class="dot"></span>' +
      '      <span>CAD</span>' +
      '    </span>' +
      '    <select id="doc-select" class="doc-select" title="已開啟的 CAD 模型"></select>' +
      '    <button id="btn-home" class="btn" title="顯示 text-to-cad 近期模型首頁">首頁</button>' +
      '    <button id="btn-browse" class="btn" title="開啟本機檔案選擇器（支援 >20MB / 700MB+ 大型 CAD 檔案）">瀏覽檔案…</button>' +
      '    <button id="btn-open-toggle" class="btn primary" title="輸入本機 .step / .stl / .3mf / .glb 路徑開啟（支援任意大小）">輸入路徑</button>' +
      '    <button id="btn-reload" class="btn" title="重新載入目前模型">↻</button>' +
      '  </div>' +
      '  <div id="open-bar" class="open-bar">' +
      '    <input id="open-input" class="open-input" type="text" placeholder="輸入本機路徑（例如 D:\\\\models\\\\part.step）後按 Enter…" />' +
      '    <button id="btn-open-go" class="btn primary">載入</button>' +
      '    <button id="btn-open-cancel" class="btn">取消</button>' +
      '  </div>' +
      '  <div id="status-banner" class="status-banner">' +
      '    <span id="status-text"></span>' +
      '    <button id="status-dismiss" class="status-dismiss" title="關閉訊息" aria-label="關閉訊息">×</button>' +
      '  </div>' +
      '</div>';

    var wrap = shadow.querySelector(".wrap");
    var docSelect = shadow.getElementById("doc-select");
    var statusDot = shadow.getElementById("status-dot");
    var statusBanner = shadow.getElementById("status-banner");
    var statusText = shadow.getElementById("status-text");
    var statusDismiss = shadow.getElementById("status-dismiss");
    var openBar = shadow.getElementById("open-bar");
    var openInput = shadow.getElementById("open-input");
    var btnBrowse = shadow.getElementById("btn-browse");
    var btnOpenGo = shadow.getElementById("btn-open-go");

    function updateOffset() {
      var h = wrap ? Math.ceil(wrap.getBoundingClientRect().height) : 36;
      if (h > 0) {
        document.documentElement.style.setProperty("--ag-cad-offset", h + "px");
      }
    }

    if (typeof ResizeObserver === "function" && wrap) {
      new ResizeObserver(updateOffset).observe(wrap);
    }
    updateOffset();

    function setBanner(msg, kind) {
      if (!msg) {
        statusText.textContent = "";
        statusBanner.classList.remove("visible", "info");
        statusDot.classList.remove("err");
        updateOffset();
        return;
      }
      statusText.textContent = msg;
      statusBanner.classList.add("visible");
      if (kind === "info") {
        statusBanner.classList.add("info");
        statusDot.classList.remove("err");
      } else {
        statusBanner.classList.remove("info");
        statusDot.classList.add("err");
      }
      updateOffset();
    }

    function showError(msg) { setBanner(msg, "error"); }
    function showInfo(msg) { setBanner(msg, "info"); }

    function setBusy(nextBusy) {
      busy = nextBusy;
      btnBrowse.disabled = nextBusy;
      btnOpenGo.disabled = nextBusy;
    }

    function renderSelect() {
      docSelect.innerHTML = "";
      var homeOpt = document.createElement("option");
      homeOpt.value = "";
      homeOpt.textContent = historyItems.length
        ? "— 切換近期模型（共 " + historyItems.length + " 筆）—"
        : "text-to-cad 首頁（Recents）";
      docSelect.appendChild(homeOpt);

      for (var i = 0; i < historyItems.length; i++) {
        var item = historyItems[i];
        var opt = document.createElement("option");
        opt.value = item.docId;
        var sizeLabel = item.sizeBytes ? " [" + formatSizeMb(item.sizeBytes) + "]" : "";
        opt.textContent = item.filePath
          ? item.title + sizeLabel + " (" + item.filePath + ")"
          : (item.title || item.docId) + sizeLabel;
        if (item.docId === currentDocId) opt.selected = true;
        docSelect.appendChild(opt);
      }
      if (!currentDocId) {
        docSelect.value = "";
      }
    }

    function maybeShowLargeFileHint(itemOrMeta) {
      var sizeBytes = itemOrMeta && (itemOrMeta.sizeBytes || itemOrMeta.fileSizeBytes);
      if (typeof sizeBytes === "number" && sizeBytes > LARGE_FILE_THRESHOLD) {
        showInfo(
          "大型 CAD 檔案（" + formatSizeMb(sizeBytes) + "）：由本機 text-to-cad 引擎直接串流載入，已繞過 Antigravity 20MB 檢視限制。首次載入大型 STEP/XBF 可能需數十秒建置幾何網格。"
        );
      }
    }

    async function apiOpen(payload) {
      setBusy(true);
      showInfo("正在向本機 CAD 引擎載入模型（大型檔案首次雜湊與註冊可能需數秒）…");
      try {
        var res = await fetch("/_ag_cad/api/open", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cad-viewer": "1",
          },
          body: JSON.stringify(payload),
        });
        var data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || "開啟 CAD 檔案失敗");
        }
        navigateToDoc(data.docId, { force: true });
        return data;
      } finally {
        setBusy(false);
      }
    }

    async function browseLocalFile() {
      if (busy) return;
      setBusy(true);
      showInfo("請在系統檔案選擇器中選取 CAD 檔案（支援 >20MB / 700MB+ 模型）…");
      var pickedPath = null;
      try {
        var res = await fetch("/api/v1/local/pick", {
          method: "POST",
          headers: { "x-cad-viewer": "1" },
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          throw new Error(data.error || data.message || "本機檔案選擇器不可用（HTTP " + res.status + "）");
        }
        if (data.cancelled || !data.path) {
          showError("");
          return;
        }
        pickedPath = data.path;
      } catch (err) {
        openBar.classList.add("visible");
        openInput.focus();
        showError("無法開啟系統檔案選擇器，請直接貼上本機路徑：" + (err && err.message ? err.message : err));
        return;
      } finally {
        setBusy(false);
      }

      try {
        await apiOpen({ path: pickedPath });
      } catch (err) {
        openInput.value = pickedPath;
        openBar.classList.add("visible");
        showError("載入已選取的 CAD 檔案失敗：" + (err && err.message ? err.message : err));
      }
    }

    statusDismiss.addEventListener("click", function () { showError(""); });

    docSelect.addEventListener("change", function () {
      var chosen = docSelect.value || null;
      fetch("/_ag_cad/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-cad-viewer": "1" },
        body: JSON.stringify({ docId: chosen }),
      }).catch(function () {}).finally(function () {
        navigateToDoc(chosen, { force: true });
      });
    });

    shadow.getElementById("btn-home").addEventListener("click", function () {
      fetch("/_ag_cad/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-cad-viewer": "1" },
        body: JSON.stringify({ docId: null }),
      }).catch(function () {}).finally(function () {
        navigateToDoc(null, { force: true });
      });
    });

    btnBrowse.addEventListener("click", browseLocalFile);

    shadow.getElementById("btn-reload").addEventListener("click", function () {
      navigateToDoc(currentDocId, { force: true });
    });

    shadow.getElementById("btn-open-toggle").addEventListener("click", function () {
      openBar.classList.toggle("visible");
      updateOffset();
      if (openBar.classList.contains("visible")) {
        openInput.focus();
        openInput.select();
      }
    });

    shadow.getElementById("btn-open-cancel").addEventListener("click", function () {
      openBar.classList.remove("visible");
      updateOffset();
    });

    async function submitOpenInput() {
      if (busy) return;
      var value = openInput.value.trim();
      if (!value) return;
      try {
        await apiOpen({ path: value });
        openBar.classList.remove("visible");
        updateOffset();
      } catch (err) {
        showError(err && err.message ? err.message : String(err));
      }
    }

    btnOpenGo.addEventListener("click", submitOpenInput);
    openInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") submitOpenInput();
      if (e.key === "Escape") {
        openBar.classList.remove("visible");
        updateOffset();
      }
    });

    renderSelect();
    if (boot.initialError) {
      showError(boot.initialError);
    } else {
      maybeShowLargeFileHint(boot.activeMeta || findHistoryItem(currentDocId));
    }

    // Refresh state from backend in case history changed after HTML render
    fetch("/_ag_cad/api/state")
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data && data.state && Array.isArray(data.state.history)) {
          historyItems = data.state.history;
          renderSelect();
          if (!boot.initialError) {
            maybeShowLargeFileHint(findHistoryItem(currentDocId));
          }
        }
      })
      .catch(function () {});

    // Zero-persistent-socket live sync:
    // Antigravity hides inactive sidecar tabs via CSS (display:none), leaving document.hidden===false.
    // Holding a permanent EventSource per tab would exhaust Chromium's 6 HTTP/1.1 connections per origin
    // once 6 tabs accumulate across conversations. Instead, poll /_ag_cad/api/poll (<1ms, immediate
    // socket release) ONLY while this tab actually has non-zero layout dimensions.
    var seenNavSeq = typeof boot.navSeq === "number" ? boot.navSeq : 0;
    var pollTimer = null;
    var pollInFlight = false;

    function isActuallyVisible() {
      if (document.hidden) return false;
      try {
        var rect = document.documentElement && document.documentElement.getBoundingClientRect();
        if (rect && rect.width === 0 && rect.height === 0) return false;
      } catch {}
      return true;
    }

    async function pollLiveUpdates() {
      if (pollInFlight || !isActuallyVisible()) return;
      pollInFlight = true;
      try {
        var res = await fetch("/_ag_cad/api/poll");
        if (!res.ok) return;
        var data = await res.json();
        if (data && data.state && Array.isArray(data.state.history)) {
          historyItems = data.state.history;
          renderSelect();
        }
        if (data && typeof data.seq === "number" && data.seq > seenNavSeq) {
          seenNavSeq = data.seq;
          var targetDocId = data.lastNav ? (data.lastNav.docId || null) : (data.state && data.state.activeDocId) || null;
          if (isActuallyVisible() && targetDocId !== currentDocId) {
            navigateToDoc(targetDocId, { force: true });
          }
        }
      } catch {
        // transient network error; retry on next tick
      } finally {
        pollInFlight = false;
      }
    }

    pollTimer = setInterval(pollLiveUpdates, 1500);
    window.addEventListener("pagehide", function () {
      if (pollTimer) clearInterval(pollTimer);
    });
    window.addEventListener("beforeunload", function () {
      if (pollTimer) clearInterval(pollTimer);
    });
  }

  mountShell();
})();
`;
}

function sanitizeProxyResponseHeaders(headers, enginePort) {
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (key === "x-frame-options") continue;
    if (key === "content-security-policy") {
      const cleaned = String(rawVal)
        .replace(/frame-ancestors[^;]*(;|$)/gi, "")
        .trim();
      if (cleaned) out[rawKey] = cleaned;
      continue;
    }
    if (key === "location") {
      const loc = String(rawVal);
      const prefix = `http://127.0.0.1:${enginePort}`;
      const prefixLocalhost = `http://localhost:${enginePort}`;
      if (loc.startsWith(prefix)) {
        out[rawKey] = loc.slice(prefix.length) || "/";
      } else if (loc.startsWith(prefixLocalhost)) {
        out[rawKey] = loc.slice(prefixLocalhost.length) || "/";
      } else {
        out[rawKey] = loc;
      }
      continue;
    }
    out[rawKey] = rawVal;
  }
  out["Access-Control-Allow-Origin"] = "*";
  out["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
  out["Access-Control-Allow-Headers"] = "Content-Type, X-Sidecar-Token, x-cad-viewer, Authorization";
  return out;
}

async function fetchEngineText(enginePath, acceptHeader, attempt = 0) {
  const engine = await ensureEngine({ forceRefresh: attempt > 0 });
  const res = await fetch(`http://127.0.0.1:${engine.port}${enginePath}`, {
    headers: {
      Authorization: `Bearer ${engine.token}`,
      Accept: acceptHeader,
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 403 && attempt === 0) {
    invalidateEngineCache();
    return fetchEngineText(enginePath, acceptHeader, 1);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`CAD engine returned HTTP ${res.status} for ${enginePath}`);
  }
  return {
    text,
    contentType: res.headers.get("content-type") || "application/octet-stream",
    engine,
    status: res.status,
  };
}

async function fetchEngineHtml(enginePath, attempt = 0) {
  const result = await fetchEngineText(enginePath, "text/html,application/xhtml+xml,*/*;q=0.8", attempt);
  return { html: result.text, engine: result.engine, status: result.status };
}

async function resolveUiTargetAndState(url) {
  const queryFile = url.searchParams.get("file");
  const queryDoc = url.searchParams.get("doc");
  const queryHome = url.searchParams.get("home");

  let state = readState();
  let docId = null;
  let activeMeta = null;
  let initialError = null;

  if (queryFile) {
    try {
      const opened = await openCadTarget(queryFile);
      docId = opened.docId;
      state = opened.state;
      activeMeta = opened.entry;
    } catch (err) {
      initialError = err instanceof Error ? err.message : String(err);
    }
  } else if (queryDoc && isUuid(queryDoc)) {
    docId = queryDoc.trim();
    const existing = state.history.find((item) => item && item.docId === docId) || null;
    if (existing && existing.filePath && existing.title && existing.title !== docId) {
      state = writeState({ activeDocId: docId, history: state.history });
      activeMeta = existing;
    } else {
      // Enrich UUID entry with file name, path, and size from engine metadata
      const meta = await fetchEngineDocument(docId, { timeoutMs: 8_000 });
      if (meta) {
        const rec = recordDocumentInState({
          docId,
          title: (existing?.title && existing.title !== docId ? existing.title : null) || meta.name || docId,
          filePath: existing?.filePath || meta.filePath,
          ext: existing?.ext || meta.ext,
          sizeBytes: existing?.sizeBytes ?? meta.sizeBytes,
        });
        state = rec.state;
        activeMeta = rec.entry;
      } else if (existing) {
        state = writeState({ activeDocId: docId, history: state.history });
        activeMeta = existing;
      } else {
        try {
          const opened = await openCadTarget(docId);
          docId = opened.docId;
          state = opened.state;
          activeMeta = opened.entry;
        } catch (err) {
          initialError = err instanceof Error ? err.message : String(err);
        }
      }
    }
  } else if (queryHome === "1") {
    docId = null;
    state = writeState({ activeDocId: null, history: state.history });
  } else {
    docId = state.activeDocId && isUuid(state.activeDocId) ? state.activeDocId : null;
    if (docId) {
      activeMeta = state.history.find((item) => item && item.docId === docId) || null;
    }
  }

  return { docId, state, activeMeta, initialError };
}

async function serveInjectedViewerPage(res, { docId, state, activeMeta, initialError }, sidecarToken = null) {
  const targetPath = docId ? `/${encodeURIComponent(docId)}` : "/";
  const boot = {
    docId,
    targetPath,
    navSeq,
    state,
    activeMeta,
    initialError,
  };

  try {
    const { html: engineHtml } = await fetchEngineHtml(targetPath, 0);
    const injected = injectShellIntoEngineHtml(engineHtml, boot, sidecarToken);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(injected),
    });
    res.end(injected);
  } catch (err) {
    boot.initialError = boot.initialError || (err instanceof Error ? err.message : String(err));
    const fallback = appendTokenToHtmlAttrs(renderFallbackUiHtml(boot), sidecarToken);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(fallback),
    });
    res.end(fallback);
  }
}

function readSmallRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds buffer limit"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function prepareRetryableBody(req) {
  const method = (req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return { retryable: true, body: null };
  }
  const hasContentLength = req.headers["content-length"] !== undefined;
  const hasTransferEncoding = req.headers["transfer-encoding"] !== undefined;
  if (!hasContentLength && !hasTransferEncoding) {
    return { retryable: true, body: Buffer.alloc(0) };
  }
  if (hasContentLength) {
    const len = Number.parseInt(String(req.headers["content-length"]), 10);
    if (Number.isFinite(len) && len >= 0 && len <= MAX_RETRYABLE_BODY_BYTES) {
      const body = await readSmallRequestBody(req, MAX_RETRYABLE_BODY_BYTES);
      return { retryable: true, body };
    }
  }
  return { retryable: false, body: null };
}

async function proxyHttpToEngine(req, res, attempt = 0, prepared = null, upstreamPathOverride = null) {
  let engine;
  try {
    engine = await ensureEngine({ forceRefresh: attempt > 0 });
  } catch (err) {
    sendJson(res, 502, {
      ok: false,
      error: `Failed to reach local cad engine: ${err.message}`,
    });
    return;
  }

  let bodyState = prepared;
  if (!bodyState) {
    try {
      bodyState = await prepareRetryableBody(req);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: `Request read error: ${err.message}` });
      }
      return;
    }
  }

  const method = (req.method || "GET").toUpperCase();
  const canRetry = attempt === 0 && bodyState.retryable;
  const knownTokens = new Set();
  if (UI_TOKEN) knownTokens.add(UI_TOKEN);
  if (typeof req.headers["x-sidecar-token"] === "string" && req.headers["x-sidecar-token"].trim()) {
    knownTokens.add(req.headers["x-sidecar-token"].trim());
  }
  const upstreamPath = clampVersionPollWait(
    stripSidecarTokenFromUpstreamUrl(upstreamPathOverride || req.url, knownTokens),
    2,
  );

  const upstreamHeaders = { ...req.headers };
  upstreamHeaders.host = `127.0.0.1:${engine.port}`;
  upstreamHeaders.authorization = `Bearer ${engine.token}`;
  delete upstreamHeaders["sec-fetch-site"];
  delete upstreamHeaders.origin;
  delete upstreamHeaders.referer;
  delete upstreamHeaders["x-sidecar-token"];
  if (bodyState.body !== null) {
    upstreamHeaders["content-length"] = String(bodyState.body.length);
    delete upstreamHeaders["transfer-encoding"];
  }

  let retrying = false;
  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port: engine.port,
      path: upstreamPath,
      method,
      headers: upstreamHeaders,
    },
    (proxyRes) => {
      if (proxyRes.statusCode === 403 && canRetry) {
        retrying = true;
        cleanupAbortListeners();
        proxyRes.resume();
        invalidateEngineCache();
        proxyHttpToEngine(req, res, 1, bodyState, upstreamPathOverride);
        return;
      }
      const headers = sanitizeProxyResponseHeaders(proxyRes.headers, engine.port);
      res.writeHead(proxyRes.statusCode || 502, headers);
      proxyRes.pipe(res);
    },
  );

  // Never time out large 700MB+ asset streams, long STEP tessellations, or native file picker requests.
  proxyReq.setTimeout(0);

  const abortUpstream = () => {
    if (!retrying && !proxyReq.destroyed) {
      proxyReq.destroy();
    }
  };
  const onResClose = () => {
    if (!res.writableEnded) {
      abortUpstream();
    }
  };
  const cleanupAbortListeners = () => {
    req.off("aborted", abortUpstream);
    res.off("close", onResClose);
  };

  req.on("aborted", abortUpstream);
  res.on("close", onResClose);
  res.on("finish", cleanupAbortListeners);

  proxyReq.on("error", (err) => {
    cleanupAbortListeners();
    if (retrying || res.destroyed) return;
    if (canRetry && !res.headersSent) {
      retrying = true;
      invalidateEngineCache();
      proxyHttpToEngine(req, res, 1, bodyState, upstreamPathOverride);
      return;
    }
    if (!res.headersSent) {
      sendJson(res, 502, {
        ok: false,
        error: `CAD engine proxy error: ${err.message}`,
      });
    } else {
      res.end();
    }
  });

  if (method === "GET" || method === "HEAD") {
    proxyReq.end();
  } else if (bodyState.body !== null) {
    proxyReq.end(bodyState.body);
  } else {
    req.pipe(proxyReq);
  }
}

async function proxyUpgradeToEngine(req, socket, head) {
  try {
    const engine = await ensureEngine();
    const upstream = net.connect(engine.port, "127.0.0.1", () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        const lk = k.toLowerCase();
        if (lk === "host" || lk === "authorization" || lk === "sec-fetch-site" || lk === "origin") {
          continue;
        }
        headerLines.push(`${k}: ${v}`);
      }
      headerLines.push(`Host: 127.0.0.1:${engine.port}`);
      headerLines.push(`Authorization: Bearer ${engine.token}`);
      headerLines.push("", "");
      upstream.write(headerLines.join("\r\n"));
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  } catch {
    socket.destroy();
  }
}

const server = http.createServer(async (req, res) => {
  const reqStarted = Date.now();
  res.on("finish", () => {
    const p = (req.url || "/").split("?")[0];
    if (p !== "/_ag_cad/api/diag") {
      recordDiag({
        kind: "http",
        method: req.method,
        path: p,
        status: res.statusCode,
        ms: Date.now() - reqStarted,
        host: req.headers.host || null,
        origin: req.headers.origin || null,
        hasSidecarTok: Boolean(req.headers["x-sidecar-token"]),
      });
    }
  });

  if (!isLoopbackHostHeader(req.headers.host)) {
    sendJson(res, 403, { error: "Loopback host required" });
    return;
  }

  setCorsHeaders(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${BIND_HOST}`);
  const pathname = url.pathname;
  const reqSidecarToken =
    (typeof req.headers["x-sidecar-token"] === "string" && req.headers["x-sidecar-token"].trim()) ||
    url.searchParams.get("token")?.trim() ||
    UI_TOKEN ||
    null;

  if (pathname === "/_ag_cad/api/diag" && req.method === "GET") {
    sendJson(res, 200, { ok: true, pid: process.pid, entries: diagLog });
    return;
  }

  if (pathname === "/_ag_cad/api/diag" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      recordDiag({ kind: "client", data: body });
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === "/healthz" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      port: server.address()?.port ?? PORT,
    });
    return;
  }

  if (pathname === "/preload.js" && req.method === "GET") {
    const js = findPreloadJs();
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(js);
    return;
  }

  if (pathname === "/_ag_cad/shell.js" && req.method === "GET") {
    const js = renderShellJs();
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(js),
    });
    res.end(js);
    return;
  }

  if (pathname.startsWith("/_ag_cad/assets/")) {
    const assetRelPath = pathname.slice("/_ag_cad/assets/".length);
    const upstreamPath = "/assets/" + assetRelPath;
    const cacheHeader = HASHED_ASSET_RE.test(assetRelPath)
      ? "private, max-age=300"
      : "no-store";
    if (req.method === "GET" && /\.(?:m?js)$/i.test(assetRelPath) && reqSidecarToken) {
      try {
        const engine = await ensureEngine();
        const cacheKey = `${engine.port}:${upstreamPath}:${reqSidecarToken}`;
        let cached = getCachedAssetJs(cacheKey);
        if (!cached) {
          const fetched = await fetchEngineText(upstreamPath, "*/*", 0);
          const rewritten = rewriteJsRelativeImportsWithToken(fetched.text, reqSidecarToken);
          cached = {
            body: Buffer.from(rewritten, "utf-8"),
            contentType: fetched.contentType || "text/javascript; charset=utf-8",
          };
          setCachedAssetJs(`${fetched.engine.port}:${upstreamPath}:${reqSidecarToken}`, cached);
        }
        res.writeHead(200, {
          "Content-Type": cached.contentType,
          "Cache-Control": cacheHeader,
          "Content-Length": cached.body.length,
        });
        res.end(cached.body);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: `Failed to fetch asset ${assetRelPath}: ${err.message}` });
      }
      return;
    }
    await proxyHttpToEngine(req, res, 0, null, upstreamPath + url.search);
    return;
  }

  if (pathname === "/_ag_cad/ui.html" && req.method === "GET") {
    const resolved = await resolveUiTargetAndState(url);
    await serveInjectedViewerPage(res, resolved, reqSidecarToken);
    return;
  }

  if (pathname === "/_ag_cad/api/poll" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      seq: navSeq,
      lastNav: lastNavEvent,
      state: readState(),
    });
    return;
  }

  if (pathname === "/_ag_cad/events" && req.method === "GET") {
    // Hard server-side cap on concurrent SSE sockets (FIFO eviction of oldest clients)
    // so legacy/hidden tabs can NEVER exhaust Chromium's 6 HTTP/1.1 sockets per origin.
    while (sseClients.size >= MAX_SSE_CLIENTS) {
      const oldest = sseClients.values().next().value;
      sseClients.delete(oldest);
      try {
        oldest.end();
      } catch {
        // ignore
      }
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "connected", seq: navSeq, state: readState() })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25_000);
    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  if (pathname === "/_ag_cad/api/state" && req.method === "GET") {
    let engine = null;
    try {
      const info = await ensureEngine();
      engine = { ok: true, port: info.port, pid: info.pid };
    } catch (err) {
      engine = { ok: false, error: err.message };
    }
    sendJson(res, 200, {
      ok: true,
      state: readState(),
      engine,
    });
    return;
  }

  if (pathname === "/_ag_cad/api/documents" && req.method === "GET") {
    const recents = await fetchEngineRecents();
    sendJson(res, 200, {
      ok: true,
      state: readState(),
      recents,
    });
    return;
  }

  if (pathname === "/_ag_cad/api/open" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const target = body.path || body.docId;
      if (!target) {
        sendJson(res, 400, { ok: false, error: "Provide path or docId" });
        return;
      }
      const result = await openCadTarget(String(target), { title: body.title });
      broadcastEvent({
        type: "navigate",
        docId: result.docId,
        title: result.title,
        filePath: result.filePath,
        fileSizeBytes: result.fileSizeBytes,
        fileSizeMb: result.fileSizeMb,
        exceedsAntigravityLimit: result.exceedsAntigravityLimit,
        state: result.state,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === "/_ag_cad/api/select" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const docId = body.docId && isUuid(body.docId) ? body.docId.trim() : null;
      const current = readState();
      const next = writeState({ activeDocId: docId, history: current.history });
      sendJson(res, 200, { ok: true, state: next });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === "/_ag_cad/internal/notify" && req.method === "POST") {
    if (UI_TOKEN && req.headers["x-sidecar-token"] !== UI_TOKEN) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const state = readState();
      broadcastEvent({
        type: "navigate",
        docId: body.docId ?? state.activeDocId ?? null,
        title: body.title ?? null,
        filePath: body.filePath ?? null,
        fileSizeBytes: body.fileSizeBytes ?? null,
        fileSizeMb: body.fileSizeMb ?? null,
        exceedsAntigravityLimit: Boolean(body.exceedsAntigravityLimit),
        state,
      });
      sendJson(res, 200, { ok: true, clients: sseClients.size });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  // Keep the Antigravity switcher shell active if the user follows an HTML link to / or /<docId>
  if (req.method === "GET") {
    const accept = String(req.headers.accept || "");
    const stripped = pathname.replace(/^\/+/, "");
    const isTopDocHtml =
      accept.includes("text/html") && (pathname === "/" || isUuid(stripped));
    if (isTopDocHtml) {
      const docId = isUuid(stripped) ? stripped : null;
      const state = readState();
      const activeMeta = docId
        ? state.history.find((item) => item && item.docId === docId) || null
        : null;
      await serveInjectedViewerPage(res, {
        docId,
        state,
        activeMeta,
        initialError: null,
      }, reqSidecarToken);
      return;
    }
  }

  await proxyHttpToEngine(req, res, 0);
});

// Disable Node's default 300s requestTimeout so 700MB+ CAD streaming, long STEP tessellations,
// SSE connections, and OS file picker requests are never terminated mid-flight.
server.requestTimeout = 0;
server.headersTimeout = 60_000;

server.on("upgrade", (req, socket, head) => {
  if (!isLoopbackHostHeader(req.headers.host)) {
    socket.destroy();
    return;
  }
  proxyUpgradeToEngine(req, socket, head);
});

server.listen(PORT, BIND_HOST, () => {
  const actualPort = server.address().port;
  writeServerInfo({
    host: BIND_HOST,
    port: actualPort,
    pid: process.pid,
    token: UI_TOKEN,
    startedAt: new Date().toISOString(),
  });
  console.log(`[cad-viewer sidecar] listening on http://${BIND_HOST}:${actualPort}`);
});

function shutdown() {
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
