import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = process.cwd();
const SDK_BUILD_CACHE_KEY = "pultSdkBuildCache";

type CacheEntry = { at: number; value: string };
const g = globalThis as unknown as Record<string, CacheEntry | undefined>;
const CACHE_TTL_MS = 10_000;

function collectSdkFiles(): Array<{ rel: string; abs: string }> {
  const files: Array<{ rel: string; abs: string }> = [];
  for (const name of ["PultActions.java", "PultClient.java"]) {
    const abs = path.join(REPO_ROOT, "sdk", "android", name);
    try {
      if (statSync(abs).isFile()) {
        files.push({ rel: `sdk/android/${name}`, abs });
      }
    } catch {
      // ignore missing file
    }
  }

  const walk = (dir: string, relBase: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry);
      const rel = `${relBase}/${entry}`;
      try {
        const st = statSync(abs);
        if (st.isDirectory()) {
          walk(abs, rel);
        } else if (st.isFile() && (entry.endsWith(".java") || entry === "Config.template")) {
          files.push({ rel, abs });
        }
      } catch {
        // ignore unreadable entry
      }
    }
  };
  walk(path.join(REPO_ROOT, "sdk", "patcher", "src"), "sdk/patcher/src");
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

export function computeSdkBuildFromDisk(): string {
  const files = collectSdkFiles();
  if (files.length === 0) return "unknown";
  const hash = createHash("sha256");
  let version = "0.0.0";
  for (const file of files) {
    const raw = readFileSync(file.abs);
    const normalized = raw.toString("utf8").replace(/\r\n/g, "\n");
    if (file.rel === "sdk/android/PultClient.java") {
      const m = /public\s+static\s+final\s+String\s+VERSION\s*=\s*"([^"]+)"/.exec(normalized);
      if (m && m[1]) version = m[1].trim();
    }
    hash.update(file.rel, "utf8");
    hash.update("\0", "utf8");
    hash.update(normalized, "utf8");
    hash.update("\0", "utf8");
  }
  return `${version}+${hash.digest("hex").slice(0, 8)}`;
}

export function getCurrentSdkBuild(forceRefresh = false): string {
  const cached = g[SDK_BUILD_CACHE_KEY];
  if (!forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  const value = computeSdkBuildFromDisk();
  g[SDK_BUILD_CACHE_KEY] = { at: Date.now(), value };
  return value;
}
