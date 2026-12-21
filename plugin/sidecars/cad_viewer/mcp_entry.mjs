#!/usr/bin/env node
/**
 * Stdio MCP Server for Antigravity 2.0 CAD Viewer Sidecar
 *
 * Tools:
 *   - open_cad(path, title?): registers a local CAD file (.step/.stp/.stl/.3mf/.glb/.xbf/.dxf/...)
 *     or existing cad document UUID with the local text-to-cad engine, updates persistent state,
 *     pushes a live navigation event to any open right-side CAD Viewer panel, and returns
 *     the clickable `sidecar://` pill markdown link for chat.
 *   - list_cad_documents(): lists session-opened CAD documents + recent engine documents.
 *   - get_cad_viewer_state(): returns active document, history, and engine/sidecar runtime status.
 */

import readline from "node:readline";

import {
  buildSidecarLinks,
  ensureEngine,
  fetchEngineRecents,
  openCadTarget,
  readServerInfo,
  readState,
} from "./lib/cad_engine.mjs";

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "open_cad",
    description:
      "Opens a local 3D CAD file (.step, .stp, .stl, .3mf, .glb, .xbf, .dxf, .gsl, .urdf, .srdf, .kicad_pcb, .kicad_sch) or an existing text-to-cad document UUID in Antigravity's right-side CAD Viewer panel. Streams files of any size (including >20 MB / 700 MB+ models) directly from the local text-to-cad engine, bypassing Antigravity's hardcoded 20 MB built-in file viewer limit. Always include the returned `pillMarkdown` (`sidecar://`) link in your reply, and NEVER emit a clickable `file://` link for CAD files exceeding 20 MB.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Absolute path to a local CAD file (e.g. D:/models/part.step) or an existing text-to-cad document UUID.",
        },
        title: {
          type: "string",
          description: "Optional display label for the model in the viewer and pill link.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_cad_documents",
    description:
      "Lists recently opened CAD documents tracked by the right-side CAD Viewer and recent documents held by the local text-to-cad engine.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_cad_viewer_state",
    description:
      "Returns the current active CAD document, history, local text-to-cad engine status, and sidecar server status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

async function notifySidecar(payload) {
  const info = readServerInfo();
  if (!info) return { notified: false, reason: "sidecar_not_running" };
  try {
    const headers = { "Content-Type": "application/json" };
    if (info.token) headers["x-sidecar-token"] = info.token;
    const res = await fetch(`http://${info.host}:${info.port}/_ag_cad/internal/notify`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return { notified: false, status: res.status };
    const data = await res.json();
    return { notified: true, clients: data.clients ?? 0 };
  } catch (err) {
    return { notified: false, reason: err.message };
  }
}

async function handleToolCall(name, args) {
  if (name === "open_cad") {
    const targetPath = args?.path;
    const title = args?.title;
    const result = await openCadTarget(targetPath, { title });
    const notify = await notifySidecar({
      docId: result.docId,
      title: result.title,
      filePath: result.filePath,
      fileSizeBytes: result.fileSizeBytes,
      fileSizeMb: result.fileSizeMb,
      exceedsAntigravityLimit: result.exceedsAntigravityLimit,
    });
    const hint = result.exceedsAntigravityLimit
      ? `WARNING: This CAD file is ${result.fileSizeMb} MB, which exceeds Antigravity's ${result.antigravityLimitMb} MB built-in file viewer limit. Do NOT output a clickable file:// link for it (clicking file:// fails with "File exceeds the 20MB display limit"). Instead, show the path as plain inline code and include ${result.pillMarkdown} so the user can stream and inspect it directly in the right-side CAD Viewer.`
      : `Include ${result.pillMarkdown} in your reply so the user can open this model in the right-side CAD Viewer with one click (prefer sidecar:// over file:// for CAD files).`;
    return {
      ok: true,
      docId: result.docId,
      title: result.title,
      filePath: result.filePath,
      ext: result.ext,
      fileSizeBytes: result.fileSizeBytes,
      fileSizeMb: result.fileSizeMb,
      exceedsAntigravityLimit: result.exceedsAntigravityLimit,
      antigravityLimitMb: result.antigravityLimitMb,
      catalogPrewarmed: result.catalogPrewarmed,
      sidecarLink: result.sidecarLink,
      sidecarBaseLink: result.sidecarBaseLink,
      pillMarkdown: result.pillMarkdown,
      fallbackPillMarkdown: result.fallbackPillMarkdown,
      liveUpdated: notify.notified,
      openPanelsNotified: notify.clients ?? 0,
      hint,
    };
  }

  if (name === "list_cad_documents") {
    const state = readState();
    const recents = await fetchEngineRecents();
    return {
      ok: true,
      activeDocId: state.activeDocId,
      sessionHistory: state.history,
      engineRecents: recents.slice(0, 30),
    };
  }

  if (name === "get_cad_viewer_state") {
    const state = readState();
    const sidecar = readServerInfo();
    let engine = null;
    try {
      const info = await ensureEngine();
      engine = { ok: true, port: info.port, pid: info.pid };
    } catch (err) {
      engine = { ok: false, error: err.message };
    }
    const active =
      state.history.find((item) => item.docId === state.activeDocId) || null;
    const links = buildSidecarLinks(state.activeDocId, active?.title || "CAD Viewer");
    return {
      ok: true,
      activeDocId: state.activeDocId,
      active,
      historyCount: state.history.length,
      pillMarkdown: links.pillMarkdown,
      fallbackPillMarkdown: links.fallbackPillMarkdown,
      sidecar: sidecar ? { running: true, port: sidecar.port, pid: sidecar.pid } : { running: false },
      engine,
    };
  }

  throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  if (req.id === undefined) return; // notification
  const id = req.id;
  const method = req.method;

  try {
    if (method === "ping") {
      writeMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "initialize") {
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "cad-viewer", version: "1.0.0" },
          instructions:
            "Use open_cad(path) to load local .step/.stp/.stl/.3mf/.glb/.xbf/.dxf/.gsl/.urdf/.srdf/.kicad_pcb/.kicad_sch CAD files into the right-side CAD Viewer, and always include the returned pillMarkdown (sidecar://) link in your chat response. Antigravity's built-in file:// viewer enforces a 20 MB display limit, so NEVER output a clickable file:// link for CAD files over 20 MB (use plain inline code for the path + pillMarkdown instead).",
        },
      });
      return;
    }

    if (method === "tools/list") {
      writeMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const toolName = req.params?.name;
      const toolArgs = req.params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        });
      } catch (err) {
        if (err && typeof err.rpcCode === "number") {
          writeMessage({
            jsonrpc: "2.0",
            id,
            error: { code: err.rpcCode, message: err.message },
          });
        } else {
          writeMessage({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            },
          });
        }
      }
      return;
    }

    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (parsed && typeof parsed === "object") {
    handleRequest(parsed);
  }
});
