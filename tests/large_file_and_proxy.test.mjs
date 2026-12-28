import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES,
  ANTIGRAVITY_FILE_DISPLAY_LIMIT_MB,
  SUPPORTED_EXTENSIONS,
  bytesToMb,
  ensureEngine,
  fetchEngineRecents,
  invalidateEngineCache,
  normalizeLocalPath,
  openCadTarget,
  readState,
} from "../plugin/sidecars/cad_viewer/lib/cad_engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SERVER_SCRIPT = path.join(PROJECT_ROOT, "plugin", "sidecars", "cad_viewer", "server.mjs");
const MCP_SCRIPT = path.join(PROJECT_ROOT, "plugin", "sidecars", "cad_viewer", "mcp_entry.mjs");

function waitForServerPort(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for sidecar")), 10_000);
    let buf = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Sidecar exited early (${code})`));
    });
  });
}

function sendMcpRequests(scriptPath, env, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const responses = new Map();
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP test timed out"));
    }, 15_000);

    const rl = readline.createInterface({ input: child.stdout, terminal: false });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      responses.set(msg.id, msg);
      if (responses.size === requests.length) {
        clearTimeout(timer);
        child.kill();
        resolve(requests.map((r) => responses.get(r.id)));
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + "\n");
    }
  });
}

function createMockCadCli(tmpDir, configPath) {
  const cliPath = path.join(tmpDir, "mock_cad_cli.mjs");
  const script = `#!/usr/bin/env node
import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf-8"));
const logLine = JSON.stringify({
  args: process.argv.slice(2),
  CAD_TELEMETRY: process.env.CAD_TELEMETRY,
  DO_NOT_TRACK: process.env.DO_NOT_TRACK,
});
fs.appendFileSync(cfg.logPath, logLine + "\\n", "utf-8");

const args = process.argv.slice(2);
if (args[0] === "server" && args[1] === "start") {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}

if (args[0] === "viewer") {
  const target = args[args.length - 1];
  if (cfg.failWrongType && target && target.endsWith(".bad")) {
    console.log(JSON.stringify({ ok: false, error: "wrong_type: unsupported file" }));
    process.exit(0);
  }
  const token = cfg.rotateTokenAfterFirstCall && fs.existsSync(cfg.tokenMarkerPath)
    ? cfg.rotatedToken
    : cfg.token;
  if (cfg.rotateTokenAfterFirstCall && !fs.existsSync(cfg.tokenMarkerPath)) {
    fs.writeFileSync(cfg.tokenMarkerPath, "1", "utf-8");
  }
  const docId = cfg.docId;
  console.log(JSON.stringify({
    ok: true,
    port: cfg.port,
    token,
    pid: process.pid,
    url: \`http://127.0.0.1:\${cfg.port}/\${docId}\`,
    documents: target && !target.startsWith("--") ? [{ id: docId }] : [],
  }));
  process.exit(0);
}

console.error("Unknown mock cad command:", args.join(" "));
process.exit(1);
`;
  fs.writeFileSync(cliPath, script, "utf-8");
  return cliPath;
}

test("constants, extensions, size formatting, and file:// normalization", () => {
  assert.equal(ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES, 20 * 1024 * 1024);
  assert.equal(ANTIGRAVITY_FILE_DISPLAY_LIMIT_MB, 20);
  for (const ext of [".step", ".stp", ".stl", ".3mf", ".glb", ".xbf", ".dxf", ".gsl", ".kicad_pcb"]) {
    assert.ok(SUPPORTED_EXTENSIONS.has(ext), `Missing extension ${ext}`);
  }
  assert.equal(bytesToMb(722 * 1024 * 1024), 722);
  assert.equal(bytesToMb(21 * 1024 * 1024), 21);

  const samplePath = path.join(PROJECT_ROOT, "package.json");
  const fileUrl = pathToFileURL(samplePath).href;
  assert.equal(normalizeLocalPath(fileUrl), path.resolve(samplePath));
});

test("openCadTarget & mcp_entry handle >20MB files, prewarm catalog, preserve zero-telemetry, and warn against file://", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-cad-large-test-"));
  const docId = "11111111-2222-4333-8444-555555555555";
  const token = "mock-token-v1";
  const prewarmHits = [];

  const mockEngine = http.createServer((req, res) => {
    if (req.url === `/api/v1/documents/${docId}` && req.method === "GET") {
      prewarmHits.push({ url: req.url, auth: req.headers.authorization });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: docId, kind: "file", sha256: "deadbeef" }));
      return;
    }
    if (req.url === "/api/v1/documents" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ documents: [{ id: docId, name: "huge.step" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const enginePort = mockEngine.address().port;

  const logPath = path.join(tmpDir, "cad_calls.jsonl");
  const cfgPath = path.join(tmpDir, "mock_cfg.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ port: enginePort, token, docId, logPath, failWrongType: true }),
    "utf-8",
  );
  const mockCli = createMockCadCli(tmpDir, cfgPath);

  const largeFile = path.join(tmpDir, "assembly_21mb.step");
  fs.writeFileSync(largeFile, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf-8");
  fs.truncateSync(largeFile, 21 * 1024 * 1024);

  const badFile = path.join(tmpDir, "unsupported.bad");
  fs.writeFileSync(badFile, "not cad", "utf-8");

  const prevEnv = {
    CAD_CLI: process.env.CAD_CLI,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
  };

  try {
    process.env.CAD_CLI = mockCli;
    process.env.PLUGIN_DATA = tmpDir;
    invalidateEngineCache();

    // 1. Direct openCadTarget on >20MB file
    const result = await openCadTarget(largeFile);
    assert.equal(result.ok, true);
    assert.equal(result.docId, docId);
    assert.equal(result.fileSizeBytes, 21 * 1024 * 1024);
    assert.equal(result.fileSizeMb, 21);
    assert.equal(result.exceedsAntigravityLimit, true);
    assert.equal(result.antigravityLimitMb, 20);
    assert.equal(result.catalogPrewarmed, true);
    assert.equal(prewarmHits.length, 1);
    assert.equal(prewarmHits[0].auth, `Bearer ${token}`);

    const savedState = readState();
    assert.equal(savedState.activeDocId, docId);
    assert.equal(savedState.history[0].sizeBytes, 21 * 1024 * 1024);

    // 2. Non-retryable cad viewer error should NOT trigger `cad server start`
    await assert.rejects(() => openCadTarget(badFile), /wrong_type/);
    const callsAfterBad = fs
      .readFileSync(logPath, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      !callsAfterBad.some((c) => c.args[0] === "server" && c.args[1] === "start"),
      "Should not blindly run `cad server start` on wrong_type error",
    );
    for (const c of callsAfterBad) {
      assert.equal(c.CAD_TELEMETRY, "0", "CAD_TELEMETRY=0 must always be enforced");
      assert.equal(c.DO_NOT_TRACK, "1", "DO_NOT_TRACK=1 must always be enforced");
    }

    // 3. fetchEngineRecents queries /api/v1/documents
    const recents = await fetchEngineRecents();
    assert.equal(recents.length, 1);
    assert.equal(recents[0].id, docId);

    // 4. MCP open_cad returns explicit warning hint forbidding file:// links for >20MB files
    const mcpResponses = await sendMcpRequests(
      MCP_SCRIPT,
      {
        ...process.env,
        CAD_CLI: mockCli,
        PLUGIN_DATA: tmpDir,
      },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open_cad", arguments: { path: largeFile } } },
      ],
    );
    const mcpPayload = JSON.parse(mcpResponses[1].result.content[0].text);
    assert.equal(mcpPayload.exceedsAntigravityLimit, true);
    assert.equal(mcpPayload.fileSizeMb, 21);
    assert.match(mcpPayload.hint, /Do NOT output a clickable file:\/\//i);
    assert.ok(mcpPayload.hint.includes(mcpPayload.pillMarkdown));
  } finally {
    if (prevEnv.CAD_CLI === undefined) delete process.env.CAD_CLI;
    else process.env.CAD_CLI = prevEnv.CAD_CLI;
    if (prevEnv.PLUGIN_DATA === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevEnv.PLUGIN_DATA;
    invalidateEngineCache();
    mockEngine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sidecar proxy cleans up aborted large streams and safely retries small POSTs on 403 token rotation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-cad-proxy-test-"));
  const docId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const oldToken = "stale-token";
  const newToken = "fresh-token";

  let upstreamStreamAborted = false;
  let resolveStreamAborted;
  const streamAbortedPromise = new Promise((r) => {
    resolveStreamAborted = r;
  });

  const postAttempts = [];
  const pickAttempts = [];

  const mockEngine = http.createServer((req, res) => {
    if (req.url === "/mock/large-stream" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      const chunk = Buffer.alloc(64 * 1024, 0x41);
      res.write(chunk);
      const iv = setInterval(() => {
        if (!res.destroyed) res.write(chunk);
      }, 30);
      req.on("close", () => {
        clearInterval(iv);
        upstreamStreamAborted = true;
        resolveStreamAborted();
      });
      return;
    }

    if (req.url === "/api/v1/documents" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf-8");
        postAttempts.push({ auth: req.headers.authorization, bodyText });
        if (req.headers.authorization !== `Bearer ${newToken}`) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "stale token" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, echoed: JSON.parse(bodyText) }));
      });
      return;
    }

    if (req.url === "/api/v1/local/pick" && req.method === "POST") {
      pickAttempts.push({ auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${newToken}`) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stale token" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }

    if (req.url?.startsWith(`/api/v1/documents/${docId}/version`)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ receivedUrl: req.url }));
      return;
    }

    if (req.url === "/assets/index-mock.js") {
      if (req.headers.authorization !== `Bearer ${newToken}`) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("forbidden");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end('import { x } from "./vendor-mock.js"; const dyn = () => import(`./lazy-mock.js`);');
      return;
    }

    if (req.url === "/" || req.url === `/${docId}`) {
      if (req.headers.authorization !== `Bearer ${newToken}`) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("forbidden");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Frame-Options": "SAMEORIGIN",
      });
      res.end(
        `<!doctype html><html><head><script type="module" crossorigin src="./assets/index-mock.js"></script><link rel="stylesheet" href="./assets/index-mock.css"></head><body><div id="root"></div></body></html>`,
      );
      return;
    }

    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });

  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const enginePort = mockEngine.address().port;

  const logPath = path.join(tmpDir, "cad_calls.jsonl");
  const cfgPath = path.join(tmpDir, "mock_cfg.json");
  const tokenMarkerPath = path.join(tmpDir, "token_rotated");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      port: enginePort,
      token: oldToken,
      rotatedToken: newToken,
      rotateTokenAfterFirstCall: true,
      tokenMarkerPath,
      docId,
      logPath,
    }),
    "utf-8",
  );
  const mockCli = createMockCadCli(tmpDir, cfgPath);

  const serverProc = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      PLUGIN_DATA: tmpDir,
      CAD_CLI: mockCli,
      ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "ag-secret-123",
      CAD_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  try {
    const port = await waitForServerPort(serverProc);
    const base = `http://127.0.0.1:${port}`;

    // 1. Small JSON POST should retry cleanly on 403 and replay the exact JSON body
    const postPayload = { path: "D:/models/big_722mb.step" };
    const postRes = await fetch(`${base}/api/v1/documents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(postPayload),
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.deepEqual(postJson.echoed, postPayload);
    assert.equal(postAttempts.length, 2);
    assert.equal(postAttempts[0].auth, `Bearer ${oldToken}`);
    assert.equal(postAttempts[1].auth, `Bearer ${newToken}`);

    // 2. Empty-body POST /api/v1/local/pick succeeds
    const pickRes = await fetch(`${base}/api/v1/local/pick`, { method: "POST" });
    assert.equal(pickRes.status, 200);
    const pickJson = await pickRes.json();
    assert.equal(pickJson.cancelled, true);

    // 2b. Zero-iframe direct HTML injection at /_ag_cad/ui.html?doc=<uuid>
    const uiRes = await fetch(`${base}/_ag_cad/ui.html?doc=${docId}&token=ag-secret-123`);
    assert.equal(uiRes.status, 200);
    assert.equal(uiRes.headers.get("access-control-allow-origin"), "*");
    const uiHtml = await uiRes.text();
    assert.ok(!uiHtml.includes("<iframe"), "ui.html must not embed a nested <iframe>");
    assert.ok(uiHtml.includes('src="/_ag_cad/assets/index-mock.js?token=ag-secret-123"'), "Relative ./assets/ JS must be rewritten with sidecar token");
    assert.ok(uiHtml.includes('href="/_ag_cad/assets/index-mock.css?token=ag-secret-123"'), "Relative ./assets/ CSS must be rewritten with sidecar token");
    assert.ok(!/\bcrossorigin\b/i.test(uiHtml), "crossorigin attribute must be stripped for plugin:// scheme compatibility");
    assert.ok(uiHtml.includes("/preload.js?token=ag-secret-123"), "ui.html must inject /preload.js with token");
    assert.ok(uiHtml.includes("/_ag_cad/shell.js?token=ag-secret-123"), "ui.html must inject /_ag_cad/shell.js with token");
    assert.ok(uiHtml.includes(`"targetPath":"/${docId}"`), "Pre-boot shim must align pathname to /<docId>");
    // Validate every inline <script> in ui.html parses cleanly (guards against template-literal escape bugs)
    const inlineScripts = [...uiHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
      .filter((m) => !/\bsrc=/i.test(m[0]))
      .map((m) => m[1].trim())
      .filter(Boolean);
    assert.ok(inlineScripts.length >= 1, "Expected inline pre-boot script");
    for (const code of inlineScripts) {
      assert.doesNotThrow(() => new Function(code), "Inline <script> in ui.html must be syntactically valid JS");
    }

    const assetJsRes = await fetch(`${base}/_ag_cad/assets/index-mock.js?token=ag-secret-123`);
    assert.equal(assetJsRes.status, 200);
    assert.equal(assetJsRes.headers.get("access-control-allow-origin"), "*");
    const assetJs = await assetJsRes.text();
    assert.ok(assetJs.includes('"./vendor-mock.js?token=ag-secret-123"'), "Static relative JS imports must propagate sidecar token");
    assert.ok(assetJs.includes('`./lazy-mock.js?token=ag-secret-123`'), "Dynamic relative JS imports must propagate sidecar token");

    // 2c. /version long-poll wait must be clamped server-side to avoid 6-socket HTTP/1.1 starvation
    const verRes = await fetch(`${base}/api/v1/documents/${docId}/version?after=1&wait=25&progress=0&token=ag-secret-123`);
    assert.equal(verRes.status, 200);
    const verJson = await verRes.json();
    assert.ok(verJson.receivedUrl.includes("wait=2"), `Expected wait clamped to 2, got: ${verJson.receivedUrl}`);
    assert.ok(!verJson.receivedUrl.includes("ag-secret-123"), "Sidecar token should be stripped from upstream query");

    // 2d. /_ag_cad/api/poll returns instant non-blocking navSeq and /_ag_cad/events caps SSE clients to prevent 6-socket deadlock
    const pollRes = await fetch(`${base}/_ag_cad/api/poll`);
    assert.equal(pollRes.status, 200);
    const pollJson = await pollRes.json();
    assert.equal(pollJson.ok, true);
    assert.equal(typeof pollJson.seq, "number");

    const sseAc1 = new AbortController();
    const sseAc2 = new AbortController();
    const sseAc3 = new AbortController();
    try {
      const s1 = await fetch(`${base}/_ag_cad/events`, { signal: sseAc1.signal });
      const s2 = await fetch(`${base}/_ag_cad/events`, { signal: sseAc2.signal });
      const s3 = await fetch(`${base}/_ag_cad/events`, { signal: sseAc3.signal });
      assert.equal(s1.status, 200);
      assert.equal(s2.status, 200);
      assert.equal(s3.status, 200);
      // Opening a 3rd SSE client must evict (end) the 1st oldest SSE stream cleanly
      const r1 = s1.body.getReader();
      let closed = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const chunk = await r1.read();
        if (chunk.done) {
          closed = true;
          break;
        }
      }
      assert.equal(closed, true, "Oldest SSE connection should be evicted once MAX_SSE_CLIENTS (2) is exceeded");
    } finally {
      sseAc1.abort();
      sseAc2.abort();
      sseAc3.abort();
    }

    const shellRes = await fetch(`${base}/_ag_cad/shell.js`);
    assert.equal(shellRes.status, 200);
    const shellJs = await shellRes.text();
    assert.ok(shellJs.includes("attachShadow"), "Shell bar should isolate styles in Shadow DOM");
    assert.ok(shellJs.includes("btn-browse"), "Shell bar should expose native file picker button");

    // 3. Aborting a streaming download must destroy the upstream proxy request promptly
    const ac = new AbortController();
    const streamRes = await fetch(`${base}/mock/large-stream`, { signal: ac.signal });
    assert.equal(streamRes.status, 200);
    const reader = streamRes.body.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.length > 0);
    ac.abort();
    await reader.cancel().catch(() => {});

    await Promise.race([
      streamAbortedPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Upstream stream was not closed after client abort")), 3_000),
      ),
    ]);
    assert.equal(upstreamStreamAborted, true);
  } finally {
    serverProc.kill();
    mockEngine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("shipped plugin rules and skill document 20MB limit bypass and zero-telemetry invariants", () => {
  const pluginRules = fs.readFileSync(path.join(PROJECT_ROOT, "plugin", "rules", "AGENTS.md"), "utf-8");
  const pluginSkill = fs.readFileSync(
    path.join(PROJECT_ROOT, "plugin", "skills", "cad-side-viewer", "SKILL.md"),
    "utf-8",
  );

  assert.match(pluginRules, /20 MB/i);
  assert.match(pluginRules, /sidecar:\/\//);
  assert.match(pluginRules, /CAD_TELEMETRY=0/);
  assert.match(pluginRules, /DO_NOT_TRACK=1/);

  assert.match(pluginSkill, /20 MB/i);
  assert.match(pluginSkill, /sidecar:\/\//);
  assert.match(pluginSkill, /瀏覽檔案…/);
  assert.match(pluginSkill, /輸入路徑/);
});

test("ensureEngine deduplicates concurrent discovery, persists cache across invalidations, and openCadTarget uses HTTP fast-path", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-cad-longrun-test-"));
  const docId = "22222222-3333-4444-8555-666666666666";
  const token = "longrun-token-v1";
  let serverHealthHits = 0;
  let httpOpenHits = 0;

  const mockEngine = http.createServer((req, res) => {
    if (req.url === "/api/v1/server" && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403);
        res.end();
        return;
      }
      serverHealthHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/documents" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403);
        res.end();
        return;
      }
      httpOpenHits += 1;
      req.resume();
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: docId, kind: "step", api: `/api/v1/documents/step/${docId}` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const enginePort = mockEngine.address().port;

  const logPath = path.join(tmpDir, "cad_calls.jsonl");
  const cfgPath = path.join(tmpDir, "mock_cfg.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ port: enginePort, token, docId, logPath }), "utf-8");
  const mockCli = createMockCadCli(tmpDir, cfgPath);

  const sampleStep = path.join(tmpDir, "rotor.step");
  fs.writeFileSync(sampleStep, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf-8");

  const prevEnv = { CAD_CLI: process.env.CAD_CLI, PLUGIN_DATA: process.env.PLUGIN_DATA };
  const countCliCalls = () =>
    fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf-8").trim().split("\n").filter(Boolean).length : 0;

  try {
    process.env.CAD_CLI = mockCli;
    process.env.PLUGIN_DATA = tmpDir;
    invalidateEngineCache();

    // 1. 5 concurrent ensureEngine() calls must single-flight into exactly 1 CLI spawn
    const results = await Promise.all([
      ensureEngine(),
      ensureEngine(),
      ensureEngine(),
      ensureEngine(),
      ensureEngine(),
    ]);
    for (const r of results) {
      assert.equal(r.port, enginePort);
      assert.equal(r.token, token);
    }
    assert.equal(countCliCalls(), 1, "Concurrent ensureEngine() calls must deduplicate to 1 CLI spawn");

    // 2. After clearing in-memory cache (simulating process restart), persisted engine_cache.json
    //    should reconnect via HTTP /api/v1/server with ZERO additional CLI spawns
    invalidateEngineCache();
    const restored = await ensureEngine();
    assert.equal(restored.port, enginePort);
    assert.equal(countCliCalls(), 1, "Persisted engine cache must reconnect without spawning cad.exe");
    assert.ok(serverHealthHits >= 1, "Persisted engine cache must verify liveness via /api/v1/server");

    // 3. openCadTarget() should register via HTTP POST /api/v1/documents with ZERO CLI spawns
    const opened = await openCadTarget(sampleStep);
    assert.equal(opened.ok, true);
    assert.equal(opened.docId, docId);
    assert.equal(httpOpenHits, 1, "openCadTarget should use HTTP POST /api/v1/documents fast-path");
    assert.equal(countCliCalls(), 1, "openCadTarget HTTP fast-path must not spawn cad.exe");
  } finally {
    if (prevEnv.CAD_CLI === undefined) delete process.env.CAD_CLI;
    else process.env.CAD_CLI = prevEnv.CAD_CLI;
    if (prevEnv.PLUGIN_DATA === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevEnv.PLUGIN_DATA;
    invalidateEngineCache();
    mockEngine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
