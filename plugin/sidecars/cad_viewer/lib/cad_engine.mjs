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

export function getEngineCachePath() {
  return path.join(getStateDir(), "engine_cache.json");
}

export function writeEngineCacheFile(engine) {
  if (!engine || !engine.port || !engine.token) return;
  try {
    const dir = getStateDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = getEngineCachePath();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          apiUrl: engine.apiUrl || `http://127.0.0.1:${engine.port}`,
          port: Number(engine.port),
          token: String(engine.token),
          pid: engine.pid ? Number(engine.pid) : null,
          url: engine.url || null,
          savedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf-8",
    );
    fs.renameSync(tmp, file);
  } catch {
    // best-effort persistence
  }
}

export function readEngineCacheFile() {
  const file = getEngineCachePath();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (
      parsed &&
      typeof parsed.port === "number" &&
      parsed.port > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        apiUrl: parsed.apiUrl || `http://127.0.0.1:${parsed.port}`,
        port: parsed.port,
        token: parsed.token,
        pid: typeof parsed.pid === "number" ? parsed.pid : null,
        url: typeof parsed.url === "string" ? parsed.url : null,
      };
    }
  } catch {
    // missing or unreadable cache
  }
  return null;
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
let ensureEngineInFlight = null;
let ensureEngineEpoch = 0;

async function probeEngineAlive(engine, timeoutMs = 2_000) {
  if (!engine || !engine.port || !engine.token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${engine.port}/api/v1/server`, {
      headers: {
        Authorization: `Bearer ${engine.token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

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
  // Keep a verified engine cached indefinitely (no arbitrary 15s TTL that repeatedly
  // spawns Python `cad.exe` under load). Upstream 403 / ECONNREFUSED paths call
  // invalidateEngineCache() + ensureEngine({ forceRefresh: true }) automatically.
  if (!forceRefresh && cachedEngine) {
    return cachedEngine;
  }

  // Deduplicate concurrent discovery calls (single-flight) so parallel requests
  // never spawn a thundering herd of `cad.exe` subprocesses.
  if (ensureEngineInFlight && !forceRefresh) {
    return ensureEngineInFlight;
  }

  const startEpoch = ensureEngineEpoch;
  const discoveryPromise = (async () => {
    // 1. Zero-spawn fast-path: reuse persisted port/token if the daemon responds 200 on /api/v1/server.
    if (!forceRefresh) {
      const persisted = readEngineCacheFile();
      if (persisted && (await probeEngineAlive(persisted, 2_000))) {
        if (ensureEngineEpoch === startEpoch) {
          cachedEngine = persisted;
        }
        return persisted;
      }
    }

    // 2. Fallback: query or start the local cad engine via CLI using the full configurable CLI timeout
    //    (never a hardcoded 20s timeout that fails when the host CPU is busy).
    const discoveryTimeoutMs = Math.max(45_000, getCliTimeoutMs());
    let data;
    try {
      const { stdout } = await runCad(["viewer", "--no-open", "--json"], discoveryTimeoutMs);
      data = parseJsonOutput(stdout);
    } catch (firstErr) {
      if (!shouldRetryAfterServerStart(firstErr)) {
        throw firstErr;
      }
      await runCad(["server", "start"], getServerStartTimeoutMs());
      const { stdout } = await runCad(["viewer", "--no-open", "--json"], discoveryTimeoutMs);
      data = parseJsonOutput(stdout);
    }

    if (!data || !data.ok || !data.port || !data.token) {
      throw new Error(`cad viewer failed to return engine info: ${JSON.stringify(data)}`);
    }

    const discovered = {
      apiUrl: data.apiUrl || `http://127.0.0.1:${data.port}`,
      port: Number(data.port),
      token: String(data.token),
      pid: data.pid ? Number(data.pid) : null,
      url: data.url || null,
    };
    if (ensureEngineEpoch === startEpoch) {
      cachedEngine = discovered;
    }
    writeEngineCacheFile(discovered);
    return discovered;
  })();

  ensureEngineInFlight = discoveryPromise;
  try {
    return await discoveryPromise;
  } finally {
    if (ensureEngineInFlight === discoveryPromise) {
      ensureEngineInFlight = null;
    }
  }
}

export function invalidateEngineCache() {
  ensureEngineEpoch += 1;
  cachedEngine = null;
  ensureEngineInFlight = null;
}

async function tryOpenViaEngineHttp(payload, timeoutMs = 15_000) {
  let engine = cachedEngine;
  if (!engine) {
    const persisted = readEngineCacheFile();
    if (persisted && (await probeEngineAlive(persisted, 2_000))) {
      cachedEngine = persisted;
      engine = persisted;
    }
  }
  if (!engine) return null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${engine.port}/api/v1/documents`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${engine.token}`,
          "Content-Type": "application/json",
          "x-cad-viewer": "1",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 403 && attempt === 0) {
        const text = await res.text().catch(() => "");
        if (/unreadable/i.test(text)) {
          throw Object.assign(new Error(`cad engine refused file: ${text}`), { nonRetryable: true });
        }
        invalidateEngineCache();
        return null;
      }
      if (res.status === 200 || res.status === 201 || res.status === 202) {
        const data = await res.json();
        if (data && typeof data.id === "string" && isUuid(data.id)) {
          return {
            ok: true,
            port: engine.port,
            token: engine.token,
            pid: engine.pid,
            apiUrl: engine.apiUrl,
            url: `http://127.0.0.1:${engine.port}/${data.id}`,
            documents: [{ id: data.id }],
          };
        }
      }
      // Fall back to CLI for 404/405/5xx or unexpected responses
      return null;
    } catch (err) {
      if (err?.nonRetryable) throw err;
      invalidateEngineCache();
      return null;
    }
  }
  return null;
}

export async function fetchEngineDocument(
  docId,
  { timeoutMs = 10_000, engine: providedEngine = null } = {},
) {
  if (!docId || !isUuid(docId)) return null;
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
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== "object") return null;
    const filePath =
      typeof data.source?.path === "string" && data.source.path.trim()
        ? data.source.path.trim()
        : typeof data.entry?.file === "string" && data.entry.file.trim()
          ? data.entry.file.trim()
          : null;
    const sizeBytes =
      typeof data.entry?.bytes === "number" && Number.isFinite(data.entry.bytes)
        ? data.entry.bytes
        : null;
    const name =
      typeof data.name === "string" && data.name.trim()
        ? data.name.trim()
        : filePath
          ? path.basename(filePath)
          : null;
    return {
      id: data.id || docId,
      name,
      filePath,
      ext: filePath ? path.extname(filePath).toLowerCase() : "",
      sizeBytes,
      raw: data,
    };
  } catch {
    return null;
  }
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

  // Fast-path: register directly via live engine HTTP API (~5ms, zero Python CLI spawn).
  // Falls back to `cad viewer --no-open --json` if the engine is not yet discovered/running
  // or does not expose POST /api/v1/documents.
  const cliTimeoutMs = getCliTimeoutMs();
  let data = await tryOpenViaEngineHttp(
    isDocUuid ? { id: targetArg } : { path: targetArg },
    15_000,
  );
  if (!data) {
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
    writeEngineCacheFile(cachedEngine);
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

  let engineDocMeta = null;
  if (isDocUuid && (!resolvedPath || fileSizeBytes === null || !existingById || existingById.title === docId)) {
    engineDocMeta = await fetchEngineDocument(docId, {
      timeoutMs: getPrewarmTimeoutMs(),
      engine: cachedEngine,
    });
    if (engineDocMeta) {
      if (!resolvedPath && engineDocMeta.filePath) resolvedPath = engineDocMeta.filePath;
      if (!ext && engineDocMeta.ext) ext = engineDocMeta.ext;
      if (fileSizeBytes === null && typeof engineDocMeta.sizeBytes === "number") {
        fileSizeBytes = engineDocMeta.sizeBytes;
      }
    }
  }

  const fileSizeMb = bytesToMb(fileSizeBytes);
  const exceedsAntigravityLimit =
    typeof fileSizeBytes === "number" && fileSizeBytes > ANTIGRAVITY_FILE_DISPLAY_LIMIT_BYTES;

  let catalogPrewarmed = Boolean(engineDocMeta);
  if (prewarm && exceedsAntigravityLimit && !catalogPrewarmed) {
    const warm = await prewarmDocumentCatalog(docId, { engine: cachedEngine });
    catalogPrewarmed = Boolean(warm.ok);
  }

  const existingTitle =
    existingById?.title && existingById.title !== docId ? existingById.title : null;
  const displayTitle =
    (typeof title === "string" && title.trim()) ||
    existingTitle ||
    engineDocMeta?.name ||
    (resolvedPath ? path.basename(resolvedPath) : docId);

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
