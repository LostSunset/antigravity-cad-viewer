# Antigravity 2.0 CAD Viewer 外掛（`text-to-cad` Sidecar + MCP）

[English](README.md) | **正體中文**

讓 **Antigravity 2.0** 直接在右側面板（`aux_pane`）顯示由本機 `text-to-cad` engine 驅動的完整互動式 3D CAD Viewer，支援對話框一鍵開啟 `sidecar://` 連結、MCP 即時自動切換，並可順暢檢視 **超過 20 MB（甚至 700 MB+）的大型 CAD 模型**，完全繞過 Antigravity 內建檔案檢視器的 20 MB 顯示上限。

## 核心特色

- **對話框一鍵開啟**：每當 Agent 建立、修改或提及 CAD 檔案時，會自動呼叫 `open_cad`，並在對話框附上可點擊的 `sidecar://cad-viewer/cad_viewer/_ag_cad/ui.html?doc=<id>` 連結，點一下即可在右側面板開啟或聚焦該 3D 模型。
- **即時自動切換**：右側 CAD Viewer 面板已開啟時，只要呼叫 `open_cad`，Sidecar 會透過 Server-Sent Events（SSE）即時推送切換事件。
- **支援大型 CAD 檔案（>20 MB / 700 MB+）**：透過 `sidecar://` 直接由本機 `text-to-cad` engine 串流讀取任意大小的檔案，完全不受 Antigravity 2.0 內建 `file://` 20 MB 上限限制；內建大型檔案目錄雜湊預熱、不限時串流代理與工具列本機檔案選擇器。
- **完整原生 3D CAD 功能**：Sidecar 透明反向代理本機 `cad` engine（支援 HTTP 與 WebSocket、自動偵測動態 port 與 Bearer token 認證、移除 iframe 限制標頭），完整保留剖面、量測、爆炸圖、模型樹、動畫與 DFM 標註等功能。
- **零外部相依 & 零遙測**：純 Node.js（`>= 20.0.0`，ESM）內建模組實作，無任何第三方 npm 套件；所有 `cad` 子程序皆強制帶入 `CAD_TELEMETRY=0` 與 `DO_NOT_TRACK=1`。
- **與 `text-to-cad` 更新完全解耦**：以獨立外掛安裝在 `~/.gemini/config/plugins/cad-viewer`，日後更新 `text-to-cad` 不會覆蓋此外掛。

## 支援格式

| 類別 | 副檔名 |
| --- | --- |
| 3D B-Rep 與組合件 | `.step`、`.stp`、`.xbf` |
| 網格與 3D 列印 | `.stl`、`.3mf`、`.glb` |
| 2D 圖面與幾何 | `.dxf`、`.gsl` |
| 機器人描述 | `.urdf`、`.srdf` |
| 電子電路（KiCad） | `.kicad_pcb`、`.kicad_sch` |
| 既有引擎文件 | `text-to-cad` 文件 UUID |

## 環境需求

- **Node.js** `>= 20.0.0`
- **Antigravity 2.0**（支援 Sidecar `aux_pane` 與 MCP）
- **本機 `text-to-cad`（`cad`）CLI**（會自動依序偵測 `CAD_CLI` 環境變數、`~/.local/bin/cad`（Windows 為 `cad.exe`）、`%APPDATA%\uv\tools\cad\Scripts\cad.exe` 或 `PATH`）

## 快速開始

```bash
# 1. 下載專案
git clone https://github.com/LostSunset/antigravity-cad-viewer.git
cd antigravity-cad-viewer

# 2. 同步安裝至 ~/.gemini/config/plugins/cad-viewer
npm run install-plugin

# 3. 執行單元測試與代理回歸測試
npm test

# 4. 執行端對端整合驗證（Sidecar + SSE + MCP + 真實 text-to-cad 反向代理）
npm run verify
# 可選：指定任意本機 CAD 檔案進行驗證
npm run verify -- /path/to/model.step
```

> **首次啟用提示**：安裝完成後，若 Antigravity 2.0 右側尚未出現 `CAD Viewer` 或 MCP 工具，請至左側 **Plugins / Installed** 確認 **CAD Viewer (text-to-cad)** 為啟用狀態，並重開一次 Antigravity 2.0。
>
> `npm run install-plugin` 採用原地覆寫同步並自動清除過時檔案，即使 Windows 上 Antigravity 正在執行外掛，也能安全重裝升級。

## 大型 CAD 檔案處理（>20 MB / 700 MB+）

Antigravity 2.0 內建的 `file://` 檔案檢視器對非影音檔案設有寫死的 **20 MB 顯示上限**，點擊超過 20 MB 的 `file://` 連結或於內建檔案瀏覽器開啟時會出現：

> `File exceeds the 20MB display limit (722MB), so it can't be opened or downloaded here.`

本外掛從端到端完整解決此限制：

1. **透過 `sidecar://` 直接串流**：點擊 `sidecar://cad-viewer/cad_viewer/_ag_cad/ui.html?doc=<id>` 會直接連向本機 loopback Sidecar，再由本機 `text-to-cad` engine 以 HTTP `Range`/`206` 分段串流檔案並於背景非同步轉換 STEP/XBF 網格，完全無 20 MB 限制。
2. **自動防止輸出 `file://` 連結**：當 `open_cad` 偵測檔案大於 20 MB 時，會回傳 `exceedsAntigravityLimit: true` 並附上明確提醒；外掛規則（`plugin/rules/AGENTS.md`）亦明確要求 Agent 對超過 20 MB 的 CAD 檔案僅以純文字行內程式碼顯示路徑，並搭配 `sidecar://` 連結，絕不輸出可點擊的 `file://` 連結。
3. **目錄雜湊自動預熱（Pre-warm）**：開啟 >20 MB 檔案時，`open_cad` 會先以較寬鬆的逾時（預設 60 秒）呼叫 `GET /api/v1/documents/<docId>` 預熱 `cad_server` 的 SHA-256 快取，避免前端 SPA 載入時的 10 秒請求逾時。
4. **不限時串流代理與中斷回收**：Sidecar 關閉 Node 預設請求逾時（`requestTimeout = 0`、`proxyReq.setTimeout(0)`）以確保數百 MB 串流不斷線，並於前端取消或切換模型時立即中止上游代理連線。
5. **從右側工具列直接開檔**：可直接點擊 CAD Viewer 頂部工具列的 **瀏覽檔案…**（透過 `POST /api/v1/local/pick` 開啟系統原生檔案選擇器）或 **輸入路徑**（貼上本機路徑），完全不經過 Antigravity 檔案瀏覽器即可開啟任意大小的模型。

## 系統架構

```text
Antigravity 2.0 對話框 / Agent
  │  stdio JSON-RPC（MCP：cad-viewer_cad_viewer）
  ▼
mcp_entry.mjs ──► cad_engine.mjs ──► 本機 `cad` CLI / text-to-cad engine（127.0.0.1:<port>）
  │                                                      ▲
  │ POST /_ag_cad/internal/notify（x-sidecar-token）     │ HTTP / Range / WS 反向代理
  ▼                                                      │（自動帶 Bearer token 與動態 port）
server.mjs（Sidecar，127.0.0.1:<port>）──────────────────┘
  │  SSE（/_ag_cad/events）+ UI 外殼（/_ag_cad/ui.html）
  ▼
Antigravity 2.0 右側面板（aux_pane）
```

- **狀態保存**：目前開啟的文件 ID、工作階段歷史（最多保留 30 筆，含檔案大小）與 Sidecar 執行資訊皆存於 `${PLUGIN_DATA}/cad_viewer/`（未設定 `PLUGIN_DATA` 時為 `~/.local/state/antigravity-cad-viewer/`）。
- **安全性**：Sidecar 嚴格只監聽 `127.0.0.1`，驗證 `Host` 標頭必須為 loopback，內部通知端點 `/_ag_cad/internal/notify` 受 `x-sidecar-token` 保護，且僅針對本機反向代理頁面移除 `X-Frame-Options` 與 `frame-ancestors`。

## MCP 工具說明

此外掛會註冊 `cad_viewer` Stdio MCP 伺服器（在 Antigravity 中顯示為 `cad-viewer_cad_viewer`），提供三個工具：

### `open_cad`

向本機 `text-to-cad` engine 註冊本機 CAD 檔案或既有的文件 UUID、更新歷史狀態、為 >20 MB 檔案預熱目錄快取，並透過 SSE 即時切換右側面板。

- **參數**：
  - `path` *（string，必填）*：本機 CAD 檔案的絕對路徑（亦支援 `file://` URL）或既有 `text-to-cad` 文件 UUID。
  - `title` *（string，選填）*：自訂顯示於檢視器下拉選單與對話框連結的名稱。
- **主要回傳欄位**：
  - `docId`、`title`、`filePath`、`ext`
  - `fileSizeBytes`、`fileSizeMb`、`exceedsAntigravityLimit`、`antigravityLimitMb`（`20`）、`catalogPrewarmed`
  - `sidecarLink`、`sidecarBaseLink`、`pillMarkdown`、`fallbackPillMarkdown`
  - `liveUpdated`、`openPanelsNotified`、`hint`

### `list_cad_documents`

列出右側 CAD Viewer 追蹤的工作階段歷史清單，以及本機 `text-to-cad` engine 目前的近期文件（查詢 `/api/v1/documents`，若不支援則自動回退至 `/api/v1/recents`）。

### `get_cad_viewer_state`

回傳目前作用中的文件、歷史筆數、可直接點擊的 `pillMarkdown` 連結、Sidecar 執行狀態（`port`、`pid`）以及本機 `text-to-cad` engine 連線狀態。

## 環境變數設定

| 環境變數 | 預設值 | 說明 |
| --- | --- | --- |
| `CAD_CLI` | 自動偵測 | 手動指定 `cad` 執行檔完整路徑。 |
| `CAD_CLI_TIMEOUT_MS` | `120000` | `cad` CLI 指令逾時時間（毫秒）。 |
| `CAD_SERVER_START_TIMEOUT_MS` | `60000` | 啟動本機 `cad` engine 背景服務的逾時時間（毫秒）。 |
| `CAD_PREWARM_TIMEOUT_MS` | `60000` | >20 MB 大型檔案預熱目錄雜湊的逾時時間（毫秒）。 |
| `CAD_TELEMETRY` | `0` *（強制）* | 所有 `cad` 子程序皆強制設為 `0`。 |
| `DO_NOT_TRACK` | `1` *（強制）* | 所有 `cad` 子程序皆強制設為 `1`。 |

## 專案結構

```text
antigravity-cad-viewer/
├── package.json
├── README.md
├── README.zh-TW.md
├── scripts/
│   ├── install_plugin.mjs             # 原地同步安裝至 ~/.gemini/config/plugins/cad-viewer
│   └── verify.mjs                     # 端對端整合驗證（Sidecar + SSE + MCP + 反向代理）
├── tests/
│   └── large_file_and_proxy.test.mjs  # 單元與代理回歸測試（`npm test`）
└── plugin/
    ├── plugin.json                    # Antigravity 2.0 外掛清單
    ├── mcp_config.json                # Stdio MCP 伺服器設定（含零遙測環境變數）
    ├── assets/logo.svg
    ├── rules/AGENTS.md                # 外掛規則：提及 CAD 檔案時自動呼叫 `open_cad` 並附 `sidecar://` 連結
    ├── skills/cad-side-viewer/SKILL.md
    └── sidecars/cad_viewer/
        ├── sidecar.json               # Antigravity aux_pane Sidecar 設定
        ├── server.mjs                 # Loopback HTTP 伺服器、UI 外殼、SSE 與 text-to-cad 反向代理
        ├── mcp_entry.mjs              # Stdio MCP 伺服器（`open_cad` / `list_cad_documents` / `get_cad_viewer_state`）
        └── lib/cad_engine.mjs         # 本機 `cad` CLI 探測、啟動、大型檔案預熱與狀態管理
```

## 常見問題排解

- **出現 `File exceeds the 20MB display limit (...), so it can't be opened or downloaded here.`**
  - 此錯誤來自 Antigravity 2.0 內建的 `file://` 檢視器，而非本外掛。請改點對話框中的 `sidecar://` 連結，或直接在右側 CAD Viewer 工具列點選 **瀏覽檔案…**／**輸入路徑** 開啟。
- **首次安裝後右側沒有出現 `CAD Viewer` 或 MCP 工具**
  - 請至 Antigravity 2.0 左側 **Plugins / Installed** 確認 **CAD Viewer (text-to-cad)** 已啟用，並重新啟動一次 Antigravity 2.0。
- **找不到 `cad` CLI 或本機引擎啟動失敗**
  - 請先於終端機確認已安裝 `text-to-cad` 且可執行 `cad viewer --no-open --json`，或將 `CAD_CLI` 設為 `cad` 執行檔的完整路徑。
- **超大型 STEP / 組合件首次開啟較慢**
  - 首次開啟會計算檔案雜湊並於背景非同步進行 B-Rep 網格化；若磁碟較慢或首次讀取受防毒掃描影響，可調高 `CAD_PREWARM_TIMEOUT_MS` 或 `CAD_CLI_TIMEOUT_MS`。
- **Windows 上 Antigravity 執行中如何更新外掛**
  - 直接執行 `npm run install-plugin` 即可安全原地同步更新，完成後重新載入或重開 Antigravity 2.0 使新版 Sidecar 與 MCP 生效。
