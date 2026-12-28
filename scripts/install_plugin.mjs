#!/usr/bin/env node
/**
 * Installs (syncs) ./plugin into ~/.gemini/config/plugins/cad-viewer for Antigravity 2.0.
 *
 * Uses in-place sync + stale-file pruning instead of deleting the root directory first,
 * so reinstalling works cleanly on Windows even while Antigravity holds an open handle
 * to the running sidecar/MCP directory. Also stamps a deterministic build hash into the
 * installed sidecar.json env so Antigravity's sidecar manager automatically restarts
 * the live sidecar process whenever server.mjs or cad_engine.mjs changes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(PROJECT_ROOT, "plugin");
const DEST_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", "cad-viewer");

function syncRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const srcEntries = fs.readdirSync(src, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  // Prune stale files/dirs that no longer exist in source
  for (const existing of fs.readdirSync(dest, { withFileTypes: true })) {
    if (!srcNames.has(existing.name)) {
      const stalePath = path.join(dest, existing.name);
      try {
        fs.rmSync(stalePath, { recursive: true, force: true });
      } catch (err) {
        console.warn(`Warning: could not remove stale path ${stalePath}: ${err.message}`);
      }
    }
  }

  for (const entry of srcEntries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      syncRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function computeSidecarBuildId(sidecarDir) {
  const hash = crypto.createHash("sha256");
  const files = [
    path.join(sidecarDir, "server.mjs"),
    path.join(sidecarDir, "mcp_entry.mjs"),
    path.join(sidecarDir, "lib", "cad_engine.mjs"),
  ];
  for (const file of files) {
    if (fs.existsSync(file)) {
      hash.update(path.basename(file));
      hash.update(fs.readFileSync(file));
    }
  }
  return hash.digest("hex").slice(0, 12);
}

function stampInstalledSidecarBuildId(destDir) {
  const sidecarDir = path.join(destDir, "sidecars", "cad_viewer");
  const sidecarJsonPath = path.join(sidecarDir, "sidecar.json");
  if (!fs.existsSync(sidecarJsonPath)) return null;
  const buildId = computeSidecarBuildId(sidecarDir);
  const manifest = JSON.parse(fs.readFileSync(sidecarJsonPath, "utf-8"));
  manifest.env = {
    ...(manifest.env && typeof manifest.env === "object" ? manifest.env : {}),
    CAD_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    CAD_SIDECAR_BUILD_ID: buildId,
  };
  fs.writeFileSync(sidecarJsonPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  return buildId;
}

if (!fs.existsSync(SRC_DIR)) {
  console.error(`Source plugin directory not found: ${SRC_DIR}`);
  process.exit(1);
}

syncRecursive(SRC_DIR, DEST_DIR);
const buildId = stampInstalledSidecarBuildId(DEST_DIR);

console.log(`Installed Antigravity plugin:`);
console.log(`  source: ${SRC_DIR}`);
console.log(`  target: ${DEST_DIR}`);
if (buildId) {
  console.log(`  sidecar build id: ${buildId}`);
}
