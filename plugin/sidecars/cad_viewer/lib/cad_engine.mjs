import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SIDECAR_ID = "cad-viewer/cad_viewer";
export const VIEW_PATH = "_ag_cad/ui.html";
export const ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES = 20 * 1024 * 1024;
export const ANTIGRAVITY_FILE_DISPLAY_LIMIT_MB = 20;

export const SUPPORTED_EXTENSIONS = new Set([
  ".step",
  ".stp",
  ".stl",
  ".3mf",
  ".glb",
  ".xbf",
  ".dxf",
  ".gsl",
  ".urdf",
  ".srdf",
  ".kicad_pcb",
  ".kicad_sch",
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export function resolveCadBinary() {
  const candidates = [];
  if (process.env.CAD_CLI && process.env.CAD_CLI.trim()) {
    candidates.push(process.env.CAD_CLI.trim());
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    candidates.push(path.join(home, ".local", "bin", "cad.exe"));
    candidates.push(
      path.join(home, "AppData", "Roaming", "uv", "tools", "cad", "Scripts", "cad.exe"),
    );
  } else {
    candidates.push(path.join(home, ".local", "bin", "cad"));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return process.platform === "win32" ? "cad.exe" : "cad";
}

function buildCadEnv() {
  return {
    ...process.env,
    CAD_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
  };
}

export function getStateDir() {
  const pluginData = process.env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return path.join(pluginData, "cad_viewer");
  }
  return path.join(os.homedir(), ".local", "state", "antigravity-cad-viewer");
}

export function getStateFilePath() {
  return path.join(getStateDir(), "state.json");
}

export function getServerInfoPath() {
  return path.join(getStateDir(), "server_info.json");
}

export function readState() {
  const file = getStateFilePath();
  try {
    const raw = fs.readFileSync(file, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        activeDocId: typeof parsed.activeDocId === "string" ? parsed.activeDocId : null,
        history: Array.isArray(parsed.history) ? parsed.history : [],
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    }
  } catch {
    // first run or missing state
  }
  return { activeDocId: null, history: [], updatedAt: null };
}

export function writeState(state) {
  const dir = getStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = getStateFilePath();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    activeDocId: state.activeDocId ?? null,
    history: Array.isArray(state.history) ? state.history.slice(0, 30) : [],
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
  return payload;
}

export function recordDocumentInState(entry) {
  const current = readState();
  const filtered = current.history.filter((item) => {
    if (!item || typeof item !== "object") return false;
    if (entry.docId && item.docId === entry.docId) return false;
    if (
      entry.filePath &&
      item.filePath &&
      path.resolve(item.filePath).toLowerCase() ===
        path.resolve(entry.filePath).toLowerCase()
    ) {
      return false;
    }
    return true;
  });
  const normalized = {
    docId: entry.docId,
    title: entry.title || (entry.filePath ? path.basename(entry.filePath) : entry.docId),
    filePath: entry.filePath || null,
    ext: entry.ext || (entry.filePath ? path.extname(entry.filePath).toLowerCase() : ""),
    sizeBytes: typeof entry.sizeBytes === "number" && Number.isFinite(entry.sizeBytes)
      ? entry.sizeBytes
      : null,
    openedAt: new Date().toISOString(),
  };
  const next = writeState({
    activeDocId: normalized.docId,
    history: [normalized, ...filtered].slice(0, 30),
  });
  return { state: next, entry: normalized };
}

export function writeServerInfo(info) {
  const dir = getStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = getServerInfoPath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
}

export function readServerInfo() {
  const file = getServerInfoPath();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (
      parsed &&
      typeof parsed.host === "string" &&
      typeof parsed.port === "number" &&
      typeof parsed.pid === "number"
    ) {
      try {
        process.kill(parsed.pid, 0);
        return parsed;
      } catch (err) {
        if (err && err.code === "EPERM") return parsed;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

let cachedEngine = null;
let cachedAt = 0;
const ENGINE_CACHE_TTL_MS = 15_000;

function readPositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getCliTimeoutMs() {
  return readPositiveIntEnv("CAD_CLI_TIMEOUT_MS", 120_000);
}

export function getServerStartTimeoutMs() {
  return readPositiveIntEnv("CAD_SERVER_START_TIMEOUT_MS", 60_000);
}

export function getPrewarmTimeoutMs() {
  return readPositiveIntEnv("CAD_PREWARM_TIMEOUT_MS", 60_000);
}

export function bytesToMb(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function normalizeLocalPath(raw) {
  let cleaned = String(raw).trim();
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
      if (process.platform === "win32" && /^\/[A-Za-z]:/.test(cleaned)) {
        cleaned = cleaned.slice(1);
      }
    }
  }
  return path.resolve(cleaned);
}

function getCadSpawnSpec(args) {
  const bin = resolveCadBinary();
  if (/\.(m?js|cjs)$/i.test(bin)) {
    return { command: process.execPath, args: [bin, ...args] };
  }
  return { command: bin, args };
}

async function runCad(args, timeoutMs = getCliTimeoutMs()) {
  const spec = getCadSpawnSpec(args);
  try {
    const { stdout, stderr } = await execFileAsync(spec.command, spec.args, {
      env: buildCadEnv(),
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
    const detail = stderr || stdout || err?.message || String(err);
    const wrapped = new Error(
      err?.killed
        ? `cad ${args[0] || ""} timed out after ${timeoutMs}ms (increase CAD_CLI_TIMEOUT_MS if needed): ${detail.slice(0, 240)}`
        : `cad ${args[0] || ""} failed: ${detail.slice(0, 400)}`,
    );
    wrapped.cause = err;
    wrapped.killed = Boolean(err?.killed);
    wrapped.signal = err?.signal || null;
    wrapped.code = err?.code ?? null;
    wrapped.stdout = stdout;
    wrapped.stderr = stderr;
    throw wrapped;
  }
}

function parseJsonOutput(text) {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error(`cad viewer returned non-JSON output: ${trimmed.slice(0, 240)}`);
  }
  return JSON.parse(trimmed.slice(start, end + 1));
}

function tryParseJsonOutput(text) {
  try {
    return parseJsonOutput(text);
  } catch {
    return null;
  }
}

function shouldRetryAfterServerStart(err, parsedData = null) {
  if (err?.killed || err?.signal === "SIGTERM") {
    return false;
  }
  const serverOfflineRe =
    /(not running|server.*stopped|cannot connect|connection refused|econnrefused|failed to connect|daemon.*not|unreachable|no server)/i;
  const nonRetryableFileRe =
    /(not found|no such file|wrong_type|unsupported|not a supported|invalid extension|permission denied|is not a file|cannot read)/i;

  if (parsedData && typeof parsedData === "object" && parsedData.ok === false) {
    const msg = JSON.stringify(parsedData);
    return serverOfflineRe.test(msg);
  }

  const combined = `${err?.stderr || ""}\n${err?.stdout || ""}\n${err?.message || ""}`;
  if (serverOfflineRe.test(combined)) return true;
  if (nonRetryableFileRe.test(combined)) return false;

  const embeddedJson = tryParseJsonOutput(err?.stdout || "");
  if (embeddedJson && embeddedJson.ok === false) {
    return serverOfflineRe.test(JSON.stringify(embeddedJson));
  }

  return true;
}

export async function ensureEngine({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedEngine && now - cachedAt < ENGINE_CACHE_TTL_MS) {
    return cachedEngine;
  }

  let data;
  try {
    const { stdout } = await runCad(["viewer", "--no-open", "--json"], 20_000);
    data = parseJsonOutput(stdout);
  } catch (firstErr) {
    if (!shouldRetryAfterServerStart(firstErr)) {
      throw firstErr;
    }
    await runCad(["server", "start"], getServerStartTimeoutMs());
    const { stdout } = await runCad(["viewer", "--no-open", "--json"], 20_000);
    data = parseJsonOutput(stdout);
  }

  if (!data || !data.ok || !data.port || !data.token) {
    throw new Error(`cad viewer failed to return engine info: ${JSON.stringify(data)}`);
  }

  cachedEngine = {
    apiUrl: data.apiUrl || `http://127.0.0.1:${data.port}`,
    port: Number(data.port),
    token: String(data.token),
    pid: data.pid ? Number(data.pid) : null,
    url: data.url || null,
  };
  cachedAt = Date.now();
  return cachedEngine;
}

export function invalidateEngineCache() {
  cachedEngine = null;
  cachedAt = 0;
}

export async function prewarmDocumentCatalog(
  docId,
  { timeoutMs = getPrewarmTimeoutMs(), engine: providedEngine = null } = {},
) {
  const startedAt = Date.now();
  if (!docId || !isUuid(docId)) {
    return { ok: false, skipped: "invalid_doc_id", elapsedMs: 0 };
  }
  try {
    const engine = providedEngine || (await ensureEngine());
    const res = await fetch(
      `http://127.0.0.1:${engine.port}/api/v1/documents/${encodeURIComponent(docId)}`,
      {
        headers: {
          Authorization: `Bearer ${engine.token}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      return { ok: false, status: res.status, elapsedMs: Date.now() - startedAt };
    }
    await res.text().catch(() => "");
    return { ok: true, status: res.status, elapsedMs: Date.now() - startedAt };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

function extractDocId(viewerResult) {
  if (Array.isArray(viewerResult.documents) && viewerResult.documents.length > 0) {
    const first = viewerResult.documents[0];
    if (typeof first === "string" && first.trim()) return first.trim();
    if (first && typeof first === "object") {
      if (typeof first.id === "string" && first.id.trim()) return first.id.trim();
      if (typeof first.docId === "string" && first.docId.trim()) return first.docId.trim();
    }
  }
  if (typeof viewerResult.url === "string") {
    try {
      const parsed = new URL(viewerResult.url);
      const seg = parsed.pathname.replace(/^\/+/, "").split("/")[0];
      if (seg && isUuid(seg)) return seg;
    } catch {
      // ignore
    }
  }
  return null;
}

export function buildSidecarLinks(docId, title) {
  const safeLabel = title || docId || "CAD Viewer";
  const baseLink = `sidecar://${SIDECAR_ID}/${VIEW_PATH}`;
  const docLink = docId
    ? `sidecar://${SIDECAR_ID}/${VIEW_PATH}?doc=${encodeURIComponent(docId)}`
    : baseLink;
  return {
    baseLink,
    docLink,
    pillMarkdown: `[${safeLabel}](${docLink})`,
    fallbackPillMarkdown: `[CAD Viewer](${baseLink})`,
  };
}

export async function openCadTarget(inputPathOrId, { title, prewarm = true } = {}) {
  if (typeof inputPathOrId !== "string" || !inputPathOrId.trim()) {
    throw new Error("path must be a non-empty file path or CAD document UUID");
  }
  const raw = inputPathOrId.trim();
  const isDocUuid = isUuid(raw);

  let resolvedPath = null;
  let ext = "";
  let fileSizeBytes = null;
  let targetArg = raw;

  if (!isDocUuid) {
    resolvedPath = normalizeLocalPath(raw);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`CAD file not found: ${resolvedPath}`);
    }
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${resolvedPath}`);
    }
    fileSizeBytes = stat.size;
    ext = path.extname(resolvedPath).toLowerCase();
    targetArg = resolvedPath;
  }

  const cliTimeoutMs = getCliTimeoutMs();
  let data;
  try {
    const { stdout } = await runCad(["viewer", "--no-open", "--json", targetArg], cliTimeoutMs);
    data = parseJsonOutput(stdout);
    if (!data || !data.ok) {
      if (shouldRetryAfterServerStart(null, data)) {
        throw new Error(`cad viewer engine offline: ${JSON.stringify(data)}`);
      }
      throw Object.assign(
        new Error(`cad viewer could not open "${targetArg}": ${JSON.stringify(data)}`),
        { nonRetryable: true },
      );
    }
  } catch (firstErr) {
    if (firstErr?.nonRetryable || !shouldRetryAfterServerStart(firstErr)) {
      throw firstErr;
    }
    try {
      await runCad(["server", "start"], getServerStartTimeoutMs());
      const { stdout } = await runCad(["viewer", "--no-open", "--json", targetArg], cliTimeoutMs);
      data = parseJsonOutput(stdout);
    } catch (retryErr) {
      throw new Error(
        `Failed to open "${targetArg}" via cad viewer (initial: ${firstErr.message}; after server start: ${retryErr.message})`,
      );
    }
  }

  if (!data || !data.ok) {
    throw new Error(`cad viewer could not open "${targetArg}": ${JSON.stringify(data)}`);
  }

  if (data.port && data.token) {
    cachedEngine = {
      apiUrl: data.apiUrl || `http://127.0.0.1:${data.port}`,
      port: Number(data.port),
      token: String(data.token),
      pid: data.pid ? Number(data.pid) : null,
      url: data.url || null,
    };
    cachedAt = Date.now();
  }

  const docId = extractDocId(data) || (isDocUuid ? raw : null);
  if (!docId) {
    throw new Error(`cad viewer opened "${targetArg}" but returned no document id`);
  }

  const existingById = isDocUuid
    ? readState().history.find((item) => item && item.docId === docId) || null
    : null;

  if (existingById) {
    if (!resolvedPath && existingById.filePath) resolvedPath = existingById.filePath;
    if (!ext && existingById.ext) ext = existingById.ext;
    if (fileSizeBytes === null && typeof existingById.sizeBytes === "number") {
      fileSizeBytes = existingById.sizeBytes;
    }
  }

  const fileSizeMb = bytesToMb(fileSizeBytes);
  const exceedsAntigravityLimit =
    typeof fileSizeBytes === "number" && fileSizeBytes > ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES;

  let catalogPrewarmed = false;
  if (prewarm && exceedsAntigravityLimit) {
    const warm = await prewarmDocumentCatalog(docId, { engine: cachedEngine });
    catalogPrewarmed = Boolean(warm.ok);
  }

  const displayTitle =
    (typeof title === "string" && title.trim()) ||
    (resolvedPath ? path.basename(resolvedPath) : existingById?.title || docId);

  const { state, entry } = recordDocumentInState({
    docId,
    title: displayTitle,
    filePath: resolvedPath,
    ext,
    sizeBytes: fileSizeBytes,
  });

  const links = buildSidecarLinks(docId, displayTitle);
  return {
    ok: true,
    docId,
    title: displayTitle,
    filePath: resolvedPath,
    ext,
    fileSizeBytes,
    fileSizeMb,
    exceedsAntigravityLimit,
    antigravityLimitMb: ANTIGRAVITY_FILE_DISPLAY_LIMIT_MB,
    catalogPrewarmed,
    enginePort: cachedEngine?.port ?? data.port ?? null,
    engineUrl: data.url || null,
    sidecarLink: links.docLink,
    sidecarBaseLink: links.baseLink,
    pillMarkdown: links.pillMarkdown,
    fallbackPillMarkdown: links.fallbackPillMarkdown,
    state,
    entry,
  };
}

export async function fetchEngineRecents() {
  try {
    const engine = await ensureEngine();
    const endpoints = ["/api/v1/documents", "/api/v1/recents"];
    for (const endpoint of endpoints) {
      const res = await fetch(`http://127.0.0.1:${engine.port}${endpoint}`, {
        headers: {
          Authorization: `Bearer ${engine.token}`,
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.documents)) return data.documents;
      if (data && Array.isArray(data.items)) return data.items;
      return [];
    }
    return [];
  } catch {
    return [];
  }
}
