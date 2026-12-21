#!/usr/bin/env node
/**
 * Installs (syncs) ./plugin into ~/.gemini/config/plugins/cad-viewer for Antigravity 2.0.
 *
 * Uses in-place sync + stale-file pruning instead of deleting the root directory first,
 * so reinstalling works cleanly on Windows even while Antigravity holds an open handle
 * to the running sidecar/MCP directory.
 */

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

if (!fs.existsSync(SRC_DIR)) {
  console.error(`Source plugin directory not found: ${SRC_DIR}`);
  process.exit(1);
}

syncRecursive(SRC_DIR, DEST_DIR);

console.log(`Installed Antigravity plugin:`);
console.log(`  source: ${SRC_DIR}`);
console.log(`  target: ${DEST_DIR}`);
