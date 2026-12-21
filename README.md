# Antigravity 2.0 CAD Viewer Plugin (`text-to-cad` Sidecar + MCP)

**English** | [正體中文](README.zh-TW.md)

View interactive 3D CAD models directly inside **Antigravity 2.0's right-side panel** (`aux_pane`), powered by your local `text-to-cad` engine. Supports one-click `sidecar://` links from chat, live MCP model switching, and **unrestricted large CAD files (>20 MB / 700 MB+)** without hitting Antigravity's built-in 20 MB file viewer limit.

## Features

- **One-click open from chat**: Whenever an agent creates, modifies, or discusses a CAD file, it calls `open_cad` and surfaces a clickable `sidecar://cad-viewer/cad_viewer/_ag_cad/ui.html?doc=<id>` pill link to open or focus the 3D model in the right-side pane.
- **Live automatic switching**: When the CAD Viewer panel is already open, calling `open_cad` pushes a live Server-Sent Events (SSE) navigation update so the viewport switches immediately.
- **Large CAD files (>20 MB / 700 MB+)**: Streams files of any size directly from the local `text-to-cad` engine via `sidecar://`, bypassing Antigravity 2.0's hardcoded 20 MB `file://` viewer limit. Includes automatic catalog hash pre-warming, unlimited streaming proxy timeouts, and a native OS file picker in the sidecar toolbar.
- **Full native 3D CAD viewer**: Transparently reverse-proxies the local `cad` engine (HTTP + WebSocket, automatic dynamic port discovery and Bearer token authentication, frame-safe headers) so section views, measurements, exploded views, model tree, animations, and DFM annotations work natively.
- **Zero dependencies & zero telemetry**: Pure Node.js (`>= 20.0.0`, ESM) with zero third-party npm packages. Enforces `CAD_TELEMETRY=0` and `DO_NOT_TRACK=1` on every `cad` invocation.
- **Decoupled from `text-to-cad` updates**: Installs as an independent plugin under `~/.gemini/config/plugins/cad-viewer`, so updating `text-to-cad` will never overwrite it.

## Supported Formats

| Category | Extensions |
| --- | --- |
| 3D B-Rep & Assemblies | `.step`, `.stp`, `.xbf` |
| Mesh & 3D Printing | `.stl`, `.3mf`, `.glb` |
| 2D Drawings & Geometry | `.dxf`, `.gsl` |
| Robotics | `.urdf`, `.srdf` |
| Electronics (KiCad) | `.kicad_pcb`, `.kicad_sch` |
| Existing Engine Documents | `text-to-cad` document UUID |

## Prerequisites

- **Node.js** `>= 20.0.0`
- **Antigravity 2.0** (with sidecar `aux_pane` and MCP support)
- **Local `text-to-cad` (`cad`) CLI** installed and runnable (detected automatically from `CAD_CLI`, `~/.local/bin/cad` / `cad.exe`, `%APPDATA%\uv\tools\cad\Scripts\cad.exe` on Windows, or `PATH`)

## Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/LostSunset/antigravity-cad-viewer.git
cd antigravity-cad-viewer

# 2. Install (sync) the plugin into ~/.gemini/config/plugins/cad-viewer
npm run install-plugin

# 3. Run unit & proxy regression tests
npm test

# 4. Run end-to-end verification (Sidecar + SSE + MCP + live text-to-cad proxy)
npm run verify
# Optional: pass a specific local CAD file to verify with your own model
npm run verify -- /path/to/model.step
```

> **First-time activation**: After running `npm run install-plugin`, open **Plugins / Installed** in Antigravity 2.0, confirm **CAD Viewer (text-to-cad)** is enabled, and restart Antigravity 2.0 once if the right-side `CAD Viewer` pane or MCP tools do not appear immediately.
>
> Re-running `npm run install-plugin` performs an in-place sync with stale-file pruning, so upgrading works safely on Windows even while Antigravity is running.

## Handling Large CAD Files (>20 MB / 700 MB+)

Antigravity 2.0's built-in `file://` previewer enforces a hardcoded **20 MB display limit** for non-audio/video files, resulting in:

> `File exceeds the 20MB display limit (722MB), so it can't be opened or downloaded here.`

`antigravity-cad-viewer` avoids this completely:

1. **`sidecar://` direct streaming**: Clicking the `sidecar://cad-viewer/cad_viewer/_ag_cad/ui.html?doc=<id>` link routes to the local loopback sidecar, which streams directly from the local `text-to-cad` engine with HTTP `Range`/`206` support and asynchronous STEP/XBF tessellation—no 20 MB cap.
2. **Automatic `file://` guardrails**: When `open_cad` registers a file larger than 20 MB, it returns `exceedsAntigravityLimit: true` with an explicit warning hint, and the shipped plugin rule (`plugin/rules/AGENTS.md`) instructs agents to display the file path as plain inline code paired with the `sidecar://` pill link instead of a clickable `file://` link.
3. **Catalog hash pre-warming**: For files >20 MB, `open_cad` pre-warms `GET /api/v1/documents/<docId>` (default 60 s timeout) so the local engine's SHA-256 hash cache is ready before the viewer SPA's 10-second catalog request fires.
4. **Unlimited proxy streaming & abort cleanup**: The sidecar disables Node's default request timeout (`requestTimeout = 0`, `proxyReq.setTimeout(0)`) for multi-hundred-MB streams and immediately destroys upstream requests if the browser cancels or switches models.
5. **Open directly from the CAD Viewer toolbar**: Click **瀏覽檔案…** (native OS file picker via `POST /api/v1/local/pick`) or **輸入路徑** (paste a local path) in the right-side CAD Viewer top bar to open any local CAD file without touching Antigravity's file explorer.

## Architecture

```text
Antigravity 2.0 Chat / Agent
  │  stdio JSON-RPC (MCP: cad-viewer_cad_viewer)
  ▼
mcp_entry.mjs ──► cad_engine.mjs ──► local `cad` CLI / text-to-cad engine (127.0.0.1:<port>)
  │                                                      ▲
  │ POST /_ag_cad/internal/notify (x-sidecar-token)      │ HTTP / Range / WS reverse proxy
  ▼                                                      │ (auto Bearer token + dynamic port)
server.mjs (Sidecar, 127.0.0.1:<port>) ──────────────────┘
  │  SSE (/_ag_cad/events) + UI shell (/_ag_cad/ui.html)
  ▼
Antigravity 2.0 Right-Side Pane (aux_pane)
```

- **State persistence**: Active document ID, session history (up to 30 entries with file sizes), and running sidecar metadata are stored in `${PLUGIN_DATA}/cad_viewer/` (or `~/.local/state/antigravity-cad-viewer/` when `PLUGIN_DATA` is unset).
- **Security**: The sidecar binds strictly to `127.0.0.1`, validates loopback `Host` headers, protects `/_ag_cad/internal/notify` with `x-sidecar-token`, and strips `X-Frame-Options` / `frame-ancestors` only for local reverse-proxied viewer pages.

## MCP Tools Reference

The plugin registers the `cad_viewer` stdio MCP server (exposed in Antigravity as `cad-viewer_cad_viewer`) with three tools:

### `open_cad`

Registers a local CAD file or existing `text-to-cad` document UUID, updates viewer state, pre-warms the document catalog for files >20 MB, and pushes a live SSE update to open viewer panels.

- **Arguments**:
  - `path` *(string, required)*: Absolute path to a local CAD file (also accepts `file://` URLs) or an existing `text-to-cad` document UUID.
  - `title` *(string, optional)*: Custom display label for the viewer dropdown and chat pill link.
- **Key response fields**:
  - `docId`, `title`, `filePath`, `ext`
  - `fileSizeBytes`, `fileSizeMb`, `exceedsAntigravityLimit`, `antigravityLimitMb` (`20`), `catalogPrewarmed`
  - `sidecarLink`, `sidecarBaseLink`, `pillMarkdown`, `fallbackPillMarkdown`
  - `liveUpdated`, `openPanelsNotified`, `hint`

### `list_cad_documents`

Lists recently opened CAD documents tracked in viewer session history along with recent documents returned by the local `text-to-cad` engine (`/api/v1/documents`, with fallback to `/api/v1/recents`).

### `get_cad_viewer_state`

Returns the active document, history count, clickable `pillMarkdown` links, sidecar runtime status (`port`, `pid`), and local `text-to-cad` engine status.

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `CAD_CLI` | Auto-detected | Explicit path to the `cad` CLI executable. |
| `CAD_CLI_TIMEOUT_MS` | `120000` | Timeout (ms) for `cad` CLI invocations. |
| `CAD_SERVER_START_TIMEOUT_MS` | `60000` | Timeout (ms) when starting the local `cad` engine daemon. |
| `CAD_PREWARM_TIMEOUT_MS` | `60000` | Timeout (ms) for pre-warming the document catalog hash on files >20 MB. |
| `CAD_TELEMETRY` | `0` *(forced)* | Always forced to `0` on every `cad` child process. |
| `DO_NOT_TRACK` | `1` *(forced)* | Always forced to `1` on every `cad` child process. |

## Project Structure

```text
antigravity-cad-viewer/
├── package.json
├── README.md
├── README.zh-TW.md
├── scripts/
│   ├── install_plugin.mjs             # In-place sync installer to ~/.gemini/config/plugins/cad-viewer
│   └── verify.mjs                     # Self-contained E2E verification (Sidecar + SSE + MCP + proxy)
├── tests/
│   └── large_file_and_proxy.test.mjs  # Unit & proxy regression test suite (`npm test`)
└── plugin/
    ├── plugin.json                    # Antigravity 2.0 plugin manifest
    ├── mcp_config.json                # Stdio MCP server configuration (with zero-telemetry env)
    ├── assets/logo.svg
    ├── rules/AGENTS.md                # Plugin rule: auto-open CAD files via `open_cad` + `sidecar://`
    ├── skills/cad-side-viewer/SKILL.md
    └── sidecars/cad_viewer/
        ├── sidecar.json               # Antigravity aux_pane sidecar definition
        ├── server.mjs                 # Loopback HTTP server, UI shell, SSE, and text-to-cad proxy
        ├── mcp_entry.mjs              # Stdio MCP server (`open_cad`, `list_cad_documents`, `get_cad_viewer_state`)
        └── lib/cad_engine.mjs         # Local `cad` CLI discovery, daemon management, pre-warm, and state
```

## Troubleshooting

- **"File exceeds the 20MB display limit (...), so it can't be opened or downloaded here."**
  - This comes from Antigravity 2.0's built-in `file://` viewer, not this plugin. Click the `sidecar://` pill link in chat, or open the file directly from the right-side CAD Viewer toolbar (**瀏覽檔案…** or **輸入路徑**).
- **CAD Viewer panel or MCP tools don't appear after installation**
  - Check **Plugins / Installed** in Antigravity 2.0 to confirm **CAD Viewer (text-to-cad)** is enabled, then restart Antigravity 2.0 once.
- **`cad` CLI not found or engine fails to start**
  - Confirm `text-to-cad` (`cad`) is installed and works in your terminal (`cad viewer --no-open --json`), or set `CAD_CLI` to its full executable path.
- **Very large STEP/assembly takes a long time on first open**
  - First open hashes the file on disk and asynchronously tessellates B-Rep geometry in `text-to-cad`. If your disk is slow or antivirus scans the file on first read, increase `CAD_PREWARM_TIMEOUT_MS` or `CAD_CLI_TIMEOUT_MS`.
- **Upgrading the plugin while Antigravity is open on Windows**
  - Run `npm run install-plugin` (it syncs in place without deleting the root folder), then reload or restart Antigravity 2.0 so the updated sidecar and MCP scripts take effect.
