# Right-Side CAD Viewer Rule (Antigravity 2.0)

Whenever you create, export, modify, or discuss a local 3D CAD file (`.step`, `.stp`, `.stl`, `.3mf`, `.glb`, `.xbf`, `.dxf`, `.gsl`, `.urdf`, `.srdf`, `.kicad_pcb`, `.kicad_sch`) or a `text-to-cad` model document:

1. Call the `cad-viewer_cad_viewer` MCP tool `open_cad` with the file's absolute path (or its `cad` document UUID) so it is registered in the local `text-to-cad` engine and immediately loaded into the right-side CAD Viewer panel.
2. In your chat response, ALWAYS surface the clickable `sidecar://` pill link returned by `open_cad` (`pillMarkdown`, e.g. `[part.step](sidecar://cad-viewer/cad_viewer/_ag_cad/ui.html?doc=<id>)`) so the user can click it to open or focus the 3D CAD model directly in the right-side pane.
3. **Large CAD files (>20 MB) — NEVER emit clickable `file://` links**: Antigravity's built-in file viewer enforces a hardcoded 20 MB display limit (`"File exceeds the 20MB display limit (...), so it can't be opened or downloaded here."`). Clicking a `file://` link for any CAD file over 20 MB will fail with that error, whereas `sidecar://` streams files of any size (including 700 MB+ assemblies) directly from the local `text-to-cad` engine. For CAD files over 20 MB (`exceedsAntigravityLimit: true`), show the local path as plain inline code (backticks) paired with the `sidecar://` pill link, and prefer `sidecar://` over `file://` for all CAD files.
4. Keep `CAD_TELEMETRY=0` and `DO_NOT_TRACK=1` untouched.
