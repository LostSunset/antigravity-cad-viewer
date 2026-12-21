---
name: cad-side-viewer
description: Open and view local STEP, STP, STL, 3MF, GLB, XBF, DXF, GSL, URDF, and KiCad CAD files (including large >20MB / 700MB+ files) directly in Antigravity 2.0's right-side pane using the local text-to-cad engine, with one-click sidecar:// links in chat.
---

# Right-Side CAD Viewer (text-to-cad Sidecar)

Use this skill whenever the user wants to view, inspect, or switch `.step` / `.stp` / `.stl` / `.3mf` / `.glb` / `.xbf` / `.dxf` / `.gsl` / `.urdf` / `.srdf` / `.kicad_pcb` / `.kicad_sch` files inside Antigravity 2.0's right-side panel.

## Workflow

1. Call `open_cad` on the `cad-viewer_cad_viewer` MCP server with the absolute local file path (or `text-to-cad` document UUID):
   ```json
   { "path": "D:/path/to/model.step" }
   ```
2. Include the returned `pillMarkdown` link verbatim in your chat reply so the user can open/focus the right-side CAD Viewer in one click:
   ```markdown
   [model.step](sidecar://cad-viewer/cad_viewer/_ag_cad/ui.html?doc=<docId>)
   ```
3. To switch between previously opened files or see what models are already in the `cad` engine, call `list_cad_documents` or `get_cad_viewer_state`.

## Large CAD Files (>20 MB)

- Antigravity's built-in file viewer enforces a hardcoded **20 MB display limit** (`"File exceeds the 20MB display limit (...), so it can't be opened or downloaded here."`) when opening `file://` links or previewing files in the explorer.
- `open_cad` and the `sidecar://` link completely bypass this 20 MB cap because the local `text-to-cad` engine streams files of any size (including 700 MB+ assemblies) directly from disk and asynchronously tessellates STEP/XBF models.
- When `open_cad` returns `exceedsAntigravityLimit: true`, **never** emit a clickable `file://` link for that file — display its path as plain inline code (backticks) alongside the `sidecar://` pill link.
- Users can also open >20 MB local files directly from the right-side CAD Viewer toolbar using **瀏覽檔案…** (native OS file picker) or **輸入路徑** (paste local path) without touching Antigravity's file explorer.
