#!/usr/bin/env node
/**
 * End-to-end verification of the Antigravity 2.0 CAD Viewer Sidecar + MCP server.
 *
 * Tests:
 * 1. Spawns the installed sidecar server on an ephemeral loopback port with isolated PLUGIN_DATA.
 * 2. Verifies /healthz, /_ag_cad/ui.html, and /_ag_cad/api/state.
 * 3. Subscribes to /_ag_cad/events (SSE).
 * 4. Spawns mcp_entry.mjs over stdio, performs initialize + tools/list + tools/call(open_cad)
 *    using a real CAD file (passed via argv[2] or an auto-generated minimal STL fixture).
 * 5. Verifies live SSE push receives the matching docId and file-size metadata.
 * 6. Verifies reverse-proxied GET /<docId> returns HTTP 200 HTML (no 403 auth wall, no X-Frame-Options)
 *    and that proxied engine API endpoints (/api/v1/local/link, /_ag_cad/api/documents) respond 200.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const INSTALLED_ROOT = path.join(os.homedir(), ".gemini", "config", "plugins", "cad-viewer");
const SERVER_SCRIPT = path.join(INSTALLED_ROOT, "sidecars", "cad_viewer", "server.mjs");
const MCP_SCRIPT = path.join(INSTALLED_ROOT, "sidecars", "cad_viewer", "mcp_entry.mjs");

const MINIMAL_TETRAHEDRON_STL = [
  "solid ag_cad_verify",
  "  facet normal 0 0 -1",
  "    outer loop",
  "      vertex 0 0 0",
  "      vertex 10 0 0",
  "      vertex 0 10 0",
  "    endloop",
  "  endfacet",
  "  facet normal 0 -1 0",
  "    outer loop",
  "      vertex 0 0 0",
  "      vertex 0 0 10",
  "      vertex 10 0 0",
  "    endloop",
  "  endfacet",
  "  facet normal -1 0 0",
  "    outer loop",
  "      vertex 0 0 0",
  "      vertex 0 10 0",
  "      vertex 0 0 10",
  "    endloop",
  "  endfacet",
  "  facet normal 0.57735 0.57735 0.57735",
  "    outer loop",
  "      vertex 10 0 0",
  "      vertex 0 0 10",
  "      vertex 0 10 0",
  "    endloop",
  "  endfacet",
  "endsolid ag_cad_verify",
  "",
].join("\n");

function resolveCadFixture(tmpDir) {
  if (process.argv[2]) {
    const provided = path.resolve(process.argv[2]);
    assert.ok(fs.existsSync(provided), `Provided CAD fixture not found: ${provided}`);
    return provided;
  }
  const generated = path.join(tmpDir, "verify_tetrahedron.stl");
  fs.writeFileSync(generated, MINIMAL_TETRAHEDRON_STL, "utf-8");
  return generated;
}

async function waitForPort(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for sidecar server")), 15_000);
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
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk) => {
      process.stderr.write(`[sidecar stderr] ${chunk}`);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Sidecar exited early with code ${code}`));
    });
  });
}

class McpClient {
  constructor(scriptPath, env) {
    this.child = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.child.stderr.on("data", (d) => process.stderr.write(`[mcp stderr] ${d}`));
    const rl = readline.createInterface({ input: this.child.stdout, terminal: false });
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t) return;
      const msg = JSON.parse(t);
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 45_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  close() {
    this.child.kill();
  }
}

async function main() {
  assert.ok(fs.existsSync(SERVER_SCRIPT), `Missing installed server: ${SERVER_SCRIPT}`);
  assert.ok(fs.existsSync(MCP_SCRIPT), `Missing installed mcp_entry: ${MCP_SCRIPT}`);

  const tmpPluginData = fs.mkdtempSync(path.join(os.tmpdir(), "ag-cad-verify-"));
  const cadFixture = resolveCadFixture(tmpPluginData);
  console.log(`Using CAD fixture: ${cadFixture}`);
  const testToken = "verify-token-12345";
  const env = {
    ...process.env,
    PLUGIN_DATA: tmpPluginData,
    ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
    ANTIGRAVITY_SIDECAR_UI_TOKEN: testToken,
    CAD_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
  };

  const serverProc = spawn(process.execPath, [SERVER_SCRIPT], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const mcp = new McpClient(MCP_SCRIPT, env);
  const sseAbort = new AbortController();

  try {
    const port = await waitForPort(serverProc);
    const base = `http://127.0.0.1:${port}`;
    console.log(`1. Sidecar started on ${base}`);

    // 1. Healthz & Zero-Iframe UI shell
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.equal(health.ok, true);
    const uiRes = await fetch(`${base}/_ag_cad/ui.html`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.ok(!uiHtml.includes("<iframe"), "UI should render directly without nested <iframe>");
    assert.ok(uiHtml.includes("/preload.js"), "UI should include /preload.js");
    assert.ok(uiHtml.includes("/_ag_cad/shell.js"), "UI should include /_ag_cad/shell.js");
    assert.ok(uiHtml.includes("window.__AG_CAD_BOOT__"), "UI should include pre-boot router shim");
    assert.ok(uiHtml.includes("/_ag_cad/assets/"), "UI should rewrite text-to-cad ./assets/ to /_ag_cad/assets/");
    assert.ok(!/\bcrossorigin\b/i.test(uiHtml), "UI should strip crossorigin attributes for plugin:// compatibility");
    const shellRes = await fetch(`${base}/_ag_cad/shell.js`);
    assert.equal(shellRes.status, 200);
    const shellJs = await shellRes.text();
    assert.ok(shellJs.includes("btn-browse"), "Shell should include native file picker button");
    assert.ok(shellJs.includes("LARGE_FILE_THRESHOLD"), "Shell should include large-file hint support");
    console.log("2. /healthz, zero-iframe /_ag_cad/ui.html, and /_ag_cad/shell.js OK");

    // 2. Subscribe to SSE
    const sseEvents = [];
    const sseRes = await fetch(`${base}/_ag_cad/events`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const ssePump = (async () => {
      let partial = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          partial += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = partial.indexOf("\n\n")) >= 0) {
            const block = partial.slice(0, idx);
            partial = partial.slice(idx + 2);
            const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
            if (dataLine) {
              sseEvents.push(JSON.parse(dataLine.slice(6)));
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    // Wait briefly for initial SSE "connected" event
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(sseEvents.some((e) => e.type === "connected"), "SSE did not send connected event");
    console.log("3. SSE /_ag_cad/events connected");

    // 3. MCP initialize + tools/list + open_cad
    const initResp = await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify", version: "1.0.0" },
    });
    assert.equal(initResp.result.serverInfo.name, "cad-viewer");

    const listResp = await mcp.request("tools/list");
    const toolNames = listResp.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["open_cad", "list_cad_documents", "get_cad_viewer_state"]);
    console.log("4. MCP initialize & tools/list OK:", toolNames.join(", "));

    const openResp = await mcp.request("tools/call", {
      name: "open_cad",
      arguments: { path: cadFixture },
    });
    assert.ok(!openResp.result.isError, `open_cad returned error: ${JSON.stringify(openResp)}`);
    const openData = JSON.parse(openResp.result.content[0].text);
    assert.equal(openData.ok, true);
    assert.ok(openData.docId, "open_cad returned no docId");
    assert.equal(typeof openData.fileSizeBytes, "number", "open_cad should return fileSizeBytes");
    assert.equal(typeof openData.fileSizeMb, "number", "open_cad should return fileSizeMb");
    assert.equal(typeof openData.exceedsAntigravityLimit, "boolean");
    assert.equal(openData.antigravityLimitMb, 20);
    assert.equal(openData.liveUpdated, true, "open_cad did not notify live sidecar");
    assert.ok(openData.openPanelsNotified >= 1, "SSE panel count should be >= 1");
    console.log(
      `5. MCP open_cad OK: docId=${openData.docId}, size=${openData.fileSizeBytes}B, pill=${openData.pillMarkdown}`,
    );

    // Wait briefly for SSE navigate event
    await new Promise((r) => setTimeout(r, 250));
    const navEvent = sseEvents.find((e) => e.type === "navigate" && e.docId === openData.docId);
    assert.ok(navEvent, "SSE did not receive live navigate event for docId");
    console.log("6. SSE live navigate push received matching docId");

    // 4. Reverse-proxy GET /<docId> -> real text-to-cad SPA HTML
    const proxiedDoc = await fetch(`${base}/${encodeURIComponent(openData.docId)}`);
    assert.equal(proxiedDoc.status, 200, `Proxied /<docId> returned HTTP ${proxiedDoc.status}`);
    assert.equal(proxiedDoc.headers.get("x-frame-options"), null, "X-Frame-Options should be stripped");
    const docHtml = await proxiedDoc.text();
    assert.ok(!docHtml.includes("can't open CAD yet"), "Proxy hit token refusal page!");
    assert.ok(docHtml.toLowerCase().includes("<!doctype html") || docHtml.includes("<html"), "Expected HTML viewer page");
    console.log(`7. Reverse proxy GET /${openData.docId} -> HTTP 200 (${docHtml.length} bytes, authenticated SPA)`);

    // 5. Reverse-proxy engine API check (/api/v1/local/link)
    const apiRes = await fetch(`${base}/api/v1/local/link`);
    assert.equal(apiRes.status, 200, `Proxied /api/v1/local/link returned HTTP ${apiRes.status}`);
    const apiJson = await apiRes.json();
    assert.ok(apiJson.link, "Expected link payload from proxied /api/v1/local/link");
    console.log("8. Reverse proxy GET /api/v1/local/link -> HTTP 200 OK");

    // 6. State & documents endpoint checks
    const stateRes = await (await fetch(`${base}/_ag_cad/api/state`)).json();
    assert.equal(stateRes.ok, true);
    assert.equal(stateRes.state.activeDocId, openData.docId);
    const docsRes = await (await fetch(`${base}/_ag_cad/api/documents`)).json();
    assert.equal(docsRes.ok, true);
    assert.ok(Array.isArray(docsRes.recents), "Expected recents array from /_ag_cad/api/documents");
    console.log(`9. /_ag_cad/api/state & /_ag_cad/api/documents OK (${docsRes.recents.length} engine docs)`);

    console.log("\nALL VERIFICATION CHECKS PASSED!");
    sseAbort.abort();
    await ssePump;
  } finally {
    sseAbort.abort();
    mcp.close();
    serverProc.kill();
    fs.rmSync(tmpPluginData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("VERIFICATION FAILED:", err);
  process.exit(1);
});
