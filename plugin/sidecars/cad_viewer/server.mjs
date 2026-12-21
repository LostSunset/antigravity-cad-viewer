#!/usr/bin/env node
/**
 * Antigravity 2.0 CAD Viewer Sidecar Server
 *
 * - Listens strictly on 127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT}
 * - Serves /_ag_cad/ui.html (slim top switcher + full-height native text-to-cad iframe)
 * - Pushes live navigation updates via SSE (/_ag_cad/events) when MCP `open_cad` runs
 * - Reverse-proxies all other routes (/, /<doc_id>, /assets/*, /api/*, WebSockets)
 *   transparently to the local text-to-cad engine with automatic Bearer authentication
 *   and dynamic port recovery.
 */

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES,
  ensureEngine,
  fetchEngineRecents,
  invalidateEngineCache,
  isUuid,
  openCadTarget,
  readState,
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
  const payload = `data: ${JSON.stringify(event)}\n\n`;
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

function renderUiHtml() {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CAD Viewer</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      --bg: #0f172a;
      --bar-bg: #111827;
      --bar-border: rgba(148, 163, 184, 0.22);
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --btn-bg: rgba(148, 163, 184, 0.12);
      --btn-hover: rgba(148, 163, 184, 0.22);
      --input-bg: rgba(15, 23, 42, 0.85);
      --ok: #34d399;
      --err: #f87171;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --bar-bg: #ffffff;
        --bar-border: rgba(15, 23, 42, 0.12);
        --text: #0f172a;
        --muted: #64748b;
        --accent: #0284c7;
        --btn-bg: rgba(15, 23, 42, 0.06);
        --btn-hover: rgba(15, 23, 42, 0.12);
        --input-bg: #f1f5f9;
        --ok: #059669;
        --err: #dc2626;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
    }
    .shell {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .topbar {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 36px;
      padding: 0 8px;
      background: var(--bar-bg);
      border-bottom: 1px solid var(--bar-border);
      flex-shrink: 0;
      user-select: none;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      color: var(--accent);
      white-space: nowrap;
      padding-right: 4px;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--ok);
      flex-shrink: 0;
    }
    .dot.err { background: var(--err); }
    select.doc-select {
      flex: 1;
      min-width: 100px;
      height: 24px;
      padding: 0 8px;
      border-radius: 5px;
      border: 1px solid var(--bar-border);
      background: var(--input-bg);
      color: var(--text);
      font-size: 12px;
      outline: none;
      text-overflow: ellipsis;
    }
    select.doc-select:focus {
      border-color: var(--accent);
    }
    .btn {
      height: 24px;
      padding: 0 8px;
      border-radius: 5px;
      border: 1px solid var(--bar-border);
      background: var(--btn-bg);
      color: var(--text);
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { background: var(--btn-hover); }
    .btn.primary {
      border-color: var(--accent);
      color: var(--accent);
    }
    .btn:disabled {
      opacity: 0.55;
      cursor: wait;
    }
    .open-bar {
      display: none;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      background: var(--bar-bg);
      border-bottom: 1px solid var(--bar-border);
      flex-shrink: 0;
    }
    .open-bar.visible { display: flex; }
    .open-input {
      flex: 1;
      height: 26px;
      padding: 0 8px;
      border-radius: 5px;
      border: 1px solid var(--bar-border);
      background: var(--input-bg);
      color: var(--text);
      font-size: 12px;
      outline: none;
    }
    .open-input:focus { border-color: var(--accent); }
    .status-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      font-size: 12px;
      background: rgba(248, 113, 113, 0.14);
      color: var(--err);
      border-bottom: 1px solid var(--bar-border);
      flex-shrink: 0;
    }
    .status-banner.info {
      background: rgba(56, 189, 248, 0.14);
      color: var(--accent);
    }
    .status-banner.visible { display: flex; }
    .status-dismiss {
      border: 0;
      background: transparent;
      color: inherit;
      cursor: pointer;
      font-size: 13px;
      line-height: 1;
      padding: 0 2px;
      opacity: 0.75;
    }
    .status-dismiss:hover { opacity: 1; }
    .viewport {
      position: relative;
      flex: 1;
      width: 100%;
      min-height: 0;
      background: var(--bg);
    }
    iframe#cad-frame {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
      background: var(--bg);
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="topbar">
      <span class="brand" title="text-to-cad local engine">
        <span id="status-dot" class="dot"></span>
        <span>CAD</span>
      </span>
      <select id="doc-select" class="doc-select" title="已開啟的 CAD 模型"></select>
      <button id="btn-home" class="btn" title="顯示 text-to-cad 近期模型首頁">首頁</button>
      <button id="btn-browse" class="btn" title="開啟本機檔案選擇器（支援 >20MB / 700MB+ 大型 CAD 檔案）">瀏覽檔案…</button>
      <button id="btn-open-toggle" class="btn primary" title="輸入本機 .step / .stl / .3mf / .glb 路徑開啟（支援任意大小）">輸入路徑</button>
      <button id="btn-reload" class="btn" title="重新載入目前模型">↻</button>
    </div>
    <div id="open-bar" class="open-bar">
      <input
        id="open-input"
        class="open-input"
        type="text"
        placeholder="輸入本機路徑（例如 D:\\models\\part.step）後按 Enter…"
      />
      <button id="btn-open-go" class="btn primary">載入</button>
      <button id="btn-open-cancel" class="btn">取消</button>
    </div>
    <div id="status-banner" class="status-banner">
      <span id="status-text"></span>
      <button id="status-dismiss" class="status-dismiss" title="關閉訊息" aria-label="關閉訊息">×</button>
    </div>
    <div class="viewport">
      <iframe id="cad-frame" title="text-to-cad Viewer" allow="clipboard-write"></iframe>
    </div>
  </div>
  <script>
    const LARGE_FILE_THRESHOLD = ${ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES};
    const frame = document.getElementById("cad-frame");
    const docSelect = document.getElementById("doc-select");
    const statusDot = document.getElementById("status-dot");
    const statusBanner = document.getElementById("status-banner");
    const statusText = document.getElementById("status-text");
    const statusDismiss = document.getElementById("status-dismiss");
    const openBar = document.getElementById("open-bar");
    const openInput = document.getElementById("open-input");
    const btnBrowse = document.getElementById("btn-browse");
    const btnOpenGo = document.getElementById("btn-open-go");

    let currentDocId = null;
    let historyItems = [];
    let busy = false;

    function formatSizeMb(bytes) {
      if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
      const mb = bytes / (1024 * 1024);
      return mb >= 100 ? mb.toFixed(0) + " MB" : mb >= 1 ? mb.toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
    }

    function setBanner(msg, kind = "error") {
      if (!msg) {
        statusText.textContent = "";
        statusBanner.classList.remove("visible", "info");
        statusDot.classList.remove("err");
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
    }

    function showError(msg) {
      setBanner(msg, "error");
    }

    function showInfo(msg) {
      setBanner(msg, "info");
    }

    function setBusy(nextBusy) {
      busy = nextBusy;
      btnBrowse.disabled = nextBusy;
      btnOpenGo.disabled = nextBusy;
    }

    function findHistoryItem(docId) {
      if (!docId) return null;
      return historyItems.find((item) => item && item.docId === docId) || null;
    }

    function maybeShowLargeFileHint(itemOrMeta) {
      const sizeBytes = itemOrMeta?.sizeBytes ?? itemOrMeta?.fileSizeBytes ?? null;
      if (typeof sizeBytes === "number" && sizeBytes > LARGE_FILE_THRESHOLD) {
        showInfo(
          "大型 CAD 檔案（" + formatSizeMb(sizeBytes) + "）：由本機 text-to-cad 引擎直接串流載入，已繞過 Antigravity 20MB 檢視限制。首次載入大型 STEP/XBF 可能需數十秒建置幾何網格。"
        );
      } else {
        showError("");
      }
    }

    function renderSelect() {
      docSelect.innerHTML = "";
      const homeOpt = document.createElement("option");
      homeOpt.value = "";
      homeOpt.textContent = historyItems.length
        ? "— 切換近期模型（共 " + historyItems.length + " 筆）—"
        : "text-to-cad 首頁（Recents）";
      docSelect.appendChild(homeOpt);

      for (const item of historyItems) {
        const opt = document.createElement("option");
        opt.value = item.docId;
        const sizeLabel = item.sizeBytes ? " [" + formatSizeMb(item.sizeBytes) + "]" : "";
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

    function navigateFrame(docId, { force = false, meta = null, preserveError = false } = {}) {
      const targetUrl = docId ? "/" + encodeURIComponent(docId) : "/";
      if (!force && currentDocId === docId && frame.dataset.loadedUrl === targetUrl) {
        return;
      }
      currentDocId = docId || null;
      frame.dataset.loadedUrl = targetUrl;
      frame.src = targetUrl;
      renderSelect();
      if (!preserveError) {
        maybeShowLargeFileHint(meta || findHistoryItem(currentDocId));
      }
    }

    async function apiOpen(payload) {
      setBusy(true);
      showInfo("正在向本機 CAD 引擎載入模型（大型檔案首次雜湊與註冊可能需數秒）…");
      try {
        const res = await fetch("/_ag_cad/api/open", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cad-viewer": "1",
          },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || "開啟 CAD 檔案失敗");
        }
        if (data.state && Array.isArray(data.state.history)) {
          historyItems = data.state.history;
        }
        navigateFrame(data.docId, { force: true, meta: data });
        return data;
      } finally {
        setBusy(false);
      }
    }

    async function browseLocalFile() {
      if (busy) return;
      setBusy(true);
      showInfo("請在系統檔案選擇器中選取 CAD 檔案（支援 >20MB / 700MB+ 模型）…");
      let pickedPath = null;
      try {
        const res = await fetch("/api/v1/local/pick", {
          method: "POST",
          headers: { "x-cad-viewer": "1" },
        });
        const data = await res.json().catch(() => ({}));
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
        showError("無法開啟系統檔案選擇器，請直接貼上本機路徑：" + (err?.message || err));
        return;
      } finally {
        setBusy(false);
      }

      try {
        await apiOpen({ path: pickedPath });
      } catch (err) {
        openInput.value = pickedPath;
        openBar.classList.add("visible");
        showError("載入已選取的 CAD 檔案失敗：" + (err?.message || err));
      }
    }

    async function bootstrap() {
      const params = new URLSearchParams(window.location.search);
      const queryDoc = params.get("doc");
      const queryFile = params.get("file");

      try {
        const res = await fetch("/_ag_cad/api/state");
        const data = await res.json();
        if (data.state && Array.isArray(data.state.history)) {
          historyItems = data.state.history;
        }
        if (queryFile) {
          await apiOpen({ path: queryFile });
        } else if (queryDoc) {
          const existing = findHistoryItem(queryDoc);
          if (existing) {
            navigateFrame(queryDoc, { force: true, meta: existing });
            fetch("/_ag_cad/api/select", {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-cad-viewer": "1" },
              body: JSON.stringify({ docId: queryDoc }),
            }).catch(() => {});
          } else {
            await apiOpen({ docId: queryDoc });
          }
        } else {
          navigateFrame(data.state?.activeDocId || null, { force: true });
        }
      } catch (err) {
        showError("無法連線至本機 CAD engine：" + (err?.message || err));
        navigateFrame(null, { force: true, preserveError: true });
      }
    }

    function connectSse() {
      const es = new EventSource("/_ag_cad/events");
      es.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.state && Array.isArray(msg.state.history)) {
            historyItems = msg.state.history;
          }
          if (msg.type === "navigate") {
            navigateFrame(msg.docId || null, { force: true, meta: msg });
          }
        } catch {
          // ignore malformed SSE
        }
      };
      es.onerror = () => {
        // EventSource auto-reconnects
      };
    }

    statusDismiss.addEventListener("click", () => showError(""));

    docSelect.addEventListener("change", () => {
      const chosen = docSelect.value || null;
      navigateFrame(chosen, { force: true });
      fetch("/_ag_cad/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-cad-viewer": "1" },
        body: JSON.stringify({ docId: chosen }),
      }).catch(() => {});
    });

    document.getElementById("btn-home").addEventListener("click", () => {
      navigateFrame(null, { force: true });
    });

    btnBrowse.addEventListener("click", browseLocalFile);

    document.getElementById("btn-reload").addEventListener("click", () => {
      navigateFrame(currentDocId, { force: true });
    });

    document.getElementById("btn-open-toggle").addEventListener("click", () => {
      openBar.classList.toggle("visible");
      if (openBar.classList.contains("visible")) {
        openInput.focus();
        openInput.select();
      }
    });

    document.getElementById("btn-open-cancel").addEventListener("click", () => {
      openBar.classList.remove("visible");
    });

    async function submitOpenInput() {
      if (busy) return;
      const value = openInput.value.trim();
      if (!value) return;
      try {
        await apiOpen({ path: value });
        openBar.classList.remove("visible");
      } catch (err) {
        showError(err?.message || String(err));
      }
    }

    btnOpenGo.addEventListener("click", submitOpenInput);
    openInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitOpenInput();
      if (e.key === "Escape") openBar.classList.remove("visible");
    });

    bootstrap();
    connectSse();
  </script>
</body>
</html>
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
  return out;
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

async function proxyHttpToEngine(req, res, attempt = 0, prepared = null) {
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

  const upstreamHeaders = { ...req.headers };
  upstreamHeaders.host = `127.0.0.1:${engine.port}`;
  upstreamHeaders.authorization = `Bearer ${engine.token}`;
  delete upstreamHeaders["sec-fetch-site"];
  delete upstreamHeaders.origin;
  delete upstreamHeaders.referer;
  if (bodyState.body !== null) {
    upstreamHeaders["content-length"] = String(bodyState.body.length);
    delete upstreamHeaders["transfer-encoding"];
  }

  let retrying = false;
  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port: engine.port,
      path: req.url,
      method,
      headers: upstreamHeaders,
    },
    (proxyRes) => {
      if (proxyRes.statusCode === 403 && canRetry) {
        retrying = true;
        cleanupAbortListeners();
        proxyRes.resume();
        invalidateEngineCache();
        proxyHttpToEngine(req, res, 1, bodyState);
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
      proxyHttpToEngine(req, res, 1, bodyState);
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
  if (!isLoopbackHostHeader(req.headers.host)) {
    sendJson(res, 403, { error: "Loopback host required" });
    return;
  }

  const url = new URL(req.url || "/", `http://${BIND_HOST}`);
  const pathname = url.pathname;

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

  if (pathname === "/_ag_cad/ui.html" && req.method === "GET") {
    const html = renderUiHtml();
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
    return;
  }

  if (pathname === "/_ag_cad/events" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "connected", state: readState() })}\n\n`);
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
