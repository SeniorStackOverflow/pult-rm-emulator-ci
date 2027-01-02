import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

/**
 * Поиск приложений и потоковая загрузка APK/XAPK из встроенного каталога
 * со строгим allowlist доменов.
 */

export const SAFE_APK_PACKAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._]{2,150}$/;
const ALLOWED_APK_HOST_RE = /(?:^|\.)(?:winudf\.com|apkpure\.net|apkpure\.com|cdnpure\.com|aptoide\.com)$/i;
const DEFAULT_DIRECT_BASE = "https://d.apkpure.net/b";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type CatalogAppItem = {
  name: string;
  packageName: string;
  versionName: string;
  sizeBytes: number | null;
  icon: string;
  fileName: string;
  source: "catalog" | "mirror";
  directAvailable: boolean;
  fallbackUrl: string;
};

export type CatalogProbe = {
  downloadUrl: string;
  fileName: string;
  sizeBytes: number | null;
  ext: ".apk" | ".xapk";
};

export type DownloadedCatalogApk = {
  inputPath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  source: "catalog" | "mirror";
};

export function isValidPackageName(value: string): boolean {
  const clean = value.trim();
  return SAFE_APK_PACKAGE_RE.test(clean) && !clean.includes("..");
}

export function isAllowedApkDownloadUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":")) {
      return false;
    }
    return ALLOWED_APK_HOST_RE.test(host);
  } catch {
    return false;
  }
}

function sanitizeFileName(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_[a-z]+pure(?=\.(?:apk|xapk|apks)$)/i, "")
    .trim()
    .slice(0, 140);
  if (!cleaned) return fallback;
  return /\.(apk|xapk|apks)$/i.test(cleaned) ? cleaned : `${cleaned}.apk`;
}

function parseVersionFromFilename(fileName: string): string {
  const m = /_(\d+(?:\.\d+)+[a-zA-Z0-9._-]*?)(?:_[a-zA-Z0-9]+)?\.(?:apk|xapk)$/i.exec(fileName);
  return m ? m[1] : "";
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onOuterAbort = () => controller.abort(outerSignal?.reason ?? new Error("cancelled"));
  if (outerSignal) {
    if (outerSignal.aborted) {
      clearTimeout(timer);
      throw new Error("cancelled");
    }
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    return await fetch(url, {
      ...init,
      headers: { "user-agent": DEFAULT_UA, ...(init.headers || {}) },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

export function selectBestCatalogProbe(
  apk: CatalogProbe | null,
  xapk: CatalogProbe | null,
): CatalogProbe | null {
  if (apk && xapk) {
    if (
      xapk.ext === ".xapk" &&
      apk.ext === ".apk" &&
      xapk.sizeBytes !== null &&
      apk.sizeBytes !== null &&
      xapk.sizeBytes - apk.sizeBytes >= 4 * 1024
    ) {
      return xapk;
    }
    return apk;
  }
  return apk ?? xapk;
}

export async function probeCatalogPackage(
  packageName: string,
  timeoutMs = 7_000,
  outerSignal?: AbortSignal,
): Promise<CatalogProbe | null> {
  const pkg = packageName.trim();
  if (!isValidPackageName(pkg)) return null;

  const directBase = (process.env.PULT_CATALOG_DIRECT_URL?.trim() || DEFAULT_DIRECT_BASE).replace(/\/$/, "");

  const probeKind = async (kind: "APK" | "XAPK"): Promise<CatalogProbe | null> => {
    const url = `${directBase}/${kind}/${encodeURIComponent(pkg)}?version=latest`;
    try {
      const res = await fetchWithTimeout(
        url,
        { method: "GET", redirect: "manual" },
        timeoutMs,
        outerSignal,
      );
      if (res.status < 300 || res.status >= 400) return null;
      const loc = res.headers.get("location") || "";
      if (!isAllowedApkDownloadUrl(loc)) return null;
      const locUrl = new URL(loc);
      const rawFile = locUrl.searchParams.get("filename") || "";
      const ext: ".apk" | ".xapk" =
        kind === "XAPK" || /\.xapk$/i.test(rawFile) ? ".xapk" : ".apk";
      const fileName = sanitizeFileName(rawFile, `${pkg}${ext}`);
      const fullSize = Number(locUrl.searchParams.get("full_size") || "0");
      const sizeBytes = Number.isFinite(fullSize) && fullSize > 0 ? fullSize : null;
      return { downloadUrl: loc, fileName, sizeBytes, ext };
    } catch {
      if (outerSignal?.aborted) throw new Error("cancelled");
      return null;
    }
  };

  const [apk, xapk] = await Promise.all([probeKind("APK"), probeKind("XAPK")]);
  return selectBestCatalogProbe(apk, xapk);
}

export async function searchApkCatalog(rawQuery: string): Promise<CatalogAppItem[]> {
  const q = rawQuery.trim();
  if (q.length < 2 || q.length > 80) {
    throw new Error("Введите название приложения или package ID (от 2 до 80 символов)");
  }

  const searchBase =
    process.env.PULT_CATALOG_SEARCH_URL?.trim() || "https://ws75.aptoide.com/api/7/apps/search";
  const searchUrl = `${searchBase.replace(/\/$/, "")}/query=${encodeURIComponent(q)}/limit=12`;

  const items: CatalogAppItem[] = [];
  const seen = new Set<string>();

  if (isValidPackageName(q) && q.includes(".")) {
    seen.add(q.toLowerCase());
    items.push({
      name: q,
      packageName: q,
      versionName: "",
      sizeBytes: null,
      icon: "",
      fileName: `${q}.apk`,
      source: "catalog",
      directAvailable: false,
      fallbackUrl: "",
    });
  }

  try {
    const res = await fetchWithTimeout(searchUrl, { method: "GET" }, 8_000);
    if (res.ok) {
      const json = (await res.json()) as {
        datalist?: { list?: Array<Record<string, unknown>> };
      };
      const rows = Array.isArray(json?.datalist?.list) ? json.datalist.list : [];
      for (const row of rows) {
        const pkg = typeof row.package === "string" ? row.package.trim() : "";
        if (!isValidPackageName(pkg)) continue;
        const pkgKey = pkg.toLowerCase();
        if (seen.has(pkgKey)) continue;
        seen.add(pkgKey);

        const fileObj =
          row.file && typeof row.file === "object" ? (row.file as Record<string, unknown>) : {};
        const name =
          typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 80) : pkg;
        const ver = typeof fileObj.vername === "string" ? fileObj.vername.trim().slice(0, 40) : "";
        const rawSize = Number(fileObj.filesize ?? row.size ?? 0);
        const sizeBytes = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : null;
        const rawIcon = typeof row.icon === "string" ? row.icon.trim() : "";
        const icon = /^https:\/\//i.test(rawIcon) ? rawIcon : "";
        const rawPath = typeof fileObj.path === "string" ? fileObj.path.trim() : "";
        const fallbackUrl = isAllowedApkDownloadUrl(rawPath) ? rawPath : "";

        items.push({
          name,
          packageName: pkg,
          versionName: ver,
          sizeBytes,
          icon,
          fileName: sanitizeFileName(`${name}${ver ? `_${ver}` : ""}.apk`, `${pkg}.apk`),
          source: "mirror",
          directAvailable: false,
          fallbackUrl,
        });
      }
    }
  } catch {
    if (items.length === 0) {
      throw new Error("Не удалось связаться с каталогом приложений — попробуйте ввести точный package ID");
    }
  }

  // Enrich top 4 results in parallel with live direct catalog metadata (filename/version/size)
  const enrichTargets = items.slice(0, 4);
  await Promise.all(
    enrichTargets.map(async (item) => {
      const probe = await probeCatalogPackage(item.packageName, 2_800);
      if (!probe) return;
      item.directAvailable = true;
      item.source = "catalog";
      const pv = parseVersionFromFilename(probe.fileName);
      item.fileName = sanitizeFileName(probe.fileName, item.fileName);
      if (probe.sizeBytes) item.sizeBytes = probe.sizeBytes;
      if (pv) item.versionName = pv;
    }),
  );

  return items.slice(0, 12);
}

async function streamUrlToFile(params: {
  url: string;
  destPath: string;
  maxBytes: number;
  signal?: AbortSignal;
  onProgress?: (downloaded: number, total: number | null) => void;
}): Promise<{ sizeBytes: number; sha256: string }> {
  if (!isAllowedApkDownloadUrl(params.url)) {
    throw new Error("Недопустимый домен загрузки APK");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), 8 * 60 * 1000);
  const onOuterAbort = () => controller.abort(params.signal?.reason ?? new Error("cancelled"));
  if (params.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer);
      throw new Error("cancelled");
    }
    params.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    const res = await fetch(params.url, {
      method: "GET",
      headers: { "user-agent": DEFAULT_UA },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Сервер загрузки вернул HTTP ${res.status}`);
    }
    if (res.url && !isAllowedApkDownloadUrl(res.url)) {
      throw new Error("Перенаправление на неразрешённый домен заблокировано");
    }

    const totalRaw = Number(res.headers.get("content-length") || "0");
    const total = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
    if (total !== null && total > params.maxBytes) {
      throw new Error(`Файл слишком большой (${Math.round(total / 1024 / 1024)} МБ)`);
    }

    const hasher = createHash("sha256");
    const ws = createWriteStream(params.destPath);
    const reader = res.body.getReader();
    let written = 0;
    let headerChecked = false;
    let headerBuf = Buffer.alloc(0);
    let lastEmit = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        written += chunk.length;
        if (written > params.maxBytes) {
          throw new Error(`Файл превышает лимит ${Math.round(params.maxBytes / 1024 / 1024)} МБ`);
        }
        if (!headerChecked) {
          headerBuf = Buffer.concat([headerBuf, chunk.subarray(0, Math.max(0, 4 - headerBuf.length))]);
          if (headerBuf.length >= 4) {
            headerChecked = true;
            if (
              headerBuf[0] !== 0x50 ||
              headerBuf[1] !== 0x4b ||
              headerBuf[2] !== 0x03 ||
              headerBuf[3] !== 0x04
            ) {
              throw new Error("Скачанный файл не является корректным APK/XAPK (не ZIP-архив)");
            }
          }
        }
        hasher.update(chunk);
        if (!ws.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              ws.off("error", onError);
              resolve();
            };
            const onError = (err: Error) => {
              ws.off("drain", onDrain);
              reject(err);
            };
            ws.once("drain", onDrain);
            ws.once("error", onError);
          });
        }
        const now = Date.now();
        if (params.onProgress && now - lastEmit >= 350) {
          lastEmit = now;
          params.onProgress(written, total);
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.end(() => resolve());
        ws.once("error", reject);
      });
    } catch (err) {
      ws.destroy();
      await rm(params.destPath, { force: true }).catch(() => {});
      throw err;
    }

    if (written < 100 || !headerChecked) {
      await rm(params.destPath, { force: true }).catch(() => {});
      throw new Error("Скачанный APK пуст или повреждён");
    }
    if (params.onProgress) params.onProgress(written, total ?? written);
    return { sizeBytes: written, sha256: hasher.digest("hex") };
  } finally {
    clearTimeout(timer);
    if (params.signal) params.signal.removeEventListener("abort", onOuterAbort);
  }
}

export async function downloadCatalogApkToDir(params: {
  packageName: string;
  destDir: string;
  fallbackUrl?: string;
  maxBytes: number;
  signal?: AbortSignal;
  onProgress?: (downloaded: number, total: number | null, source: "catalog" | "mirror") => void;
}): Promise<DownloadedCatalogApk> {
  const pkg = params.packageName.trim();
  if (!isValidPackageName(pkg)) {
    throw new Error("Некорректный package ID приложения");
  }

  let lastErr: unknown = null;

  // 1. Primary direct catalog mirror
  const probe = await probeCatalogPackage(pkg, 10_000, params.signal);
  if (probe) {
    const destPath = path.join(params.destDir, `input${probe.ext}`);
    try {
      const done = await streamUrlToFile({
        url: probe.downloadUrl,
        destPath,
        maxBytes: params.maxBytes,
        signal: params.signal,
        onProgress: (dl, total) => params.onProgress?.(dl, total ?? probe.sizeBytes, "catalog"),
      });
      return {
        inputPath: destPath,
        fileName: probe.fileName,
        sizeBytes: done.sizeBytes,
        sha256: done.sha256,
        source: "catalog",
      };
    } catch (err) {
      if (params.signal?.aborted) throw new Error("cancelled");
      lastErr = err;
    }
  }

  // 2. Fallback catalog mirror
  if (params.fallbackUrl && isAllowedApkDownloadUrl(params.fallbackUrl)) {
    const destPath = path.join(params.destDir, "input.apk");
    const done = await streamUrlToFile({
      url: params.fallbackUrl,
      destPath,
      maxBytes: params.maxBytes,
      signal: params.signal,
      onProgress: (dl, total) => params.onProgress?.(dl, total, "mirror"),
    });
    return {
      inputPath: destPath,
      fileName: sanitizeFileName(`${pkg}.apk`, `${pkg}.apk`),
      sizeBytes: done.sizeBytes,
      sha256: done.sha256,
      source: "mirror",
    };
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Не удалось найти «${pkg}» в каталоге — попробуйте загрузить APK вручную`);
}
