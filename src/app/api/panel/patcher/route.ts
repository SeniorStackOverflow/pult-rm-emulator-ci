import { collectAutoPeerUrls } from "@/lib/p2p";
import { decryptDeviceSecret } from "@/lib/secret-box";
import { createDevice, deleteDevice, getOwnedDevice, toPublicDevice } from "@/lib/store";
import { asString } from "@/lib/validate";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson, json } from "@/lib/viewer";
import {
  PATCHER_MAX_BYTES,
  isSupportedPackageFilename,
  listPatcherJobs,
  patcherAvailable,
  patcherBusy,
  startPatcherJob,
  validateApkBuffer,
  validateKeystoreOptions,
  validateRulesJson,
  validateSdkPackage,
  type PatcherCleartextMode,
} from "@/lib/patcher-jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const refresh = new URL(request.url).searchParams.get("refresh") === "1";
  const env = await patcherAvailable(refresh);
  return json({
    available: env.ready,
    canInspect: env.canInspect,
    doctor: env.doctor,
    busy: await patcherBusy(),
    maxBytes: PATCHER_MAX_BYTES,
    jobs: await listPatcherJobs(key),
  });
}

function cleanAppLabel(raw: FormDataEntryValue | null): string {
  if (typeof raw !== "string") return "";
  return asString(raw, 60).replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

function parseCleartext(raw: FormDataEntryValue | null): PatcherCleartextMode {
  if (typeof raw !== "string") return "auto";
  if (raw === "on" || raw === "off" || raw === "auto") return raw;
  return "auto";
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  let createdDeviceId = "";
  try {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return errorJson(
        `Не удалось прочитать загружаемый файл (возможно, загрузка прервана или превышен лимит ${Math.round(PATCHER_MAX_BYTES / 1024 / 1024)} МБ).`,
        400,
      );
    }
    const file = form.get("file");
    if (!(file instanceof File)) return errorJson("Нужен файл APK, XAPK или APKS", 400);
    if (file.name && !isSupportedPackageFilename(file.name)) {
      return errorJson("Поддерживаются только файлы .apk, .xapk и .apks", 400);
    }
    if (file.size <= 0 || file.size > PATCHER_MAX_BYTES) {
      return errorJson(`Размер APK должен быть от 1 байта до ${Math.round(PATCHER_MAX_BYTES / 1024 / 1024)} МБ`, 413);
    }
    const rawName = form.get("name");
    const name = (typeof rawName === "string" ? asString(rawName, 80).trim() : "")
      || (file.name || "app").replace(/\.(apk|xapk|apks)$/i, "").slice(0, 80)
      || "Пропатченное приложение";
    const rawPlatform = form.get("platform");
    const platform = typeof rawPlatform === "string" && asString(rawPlatform, 20) === "sdk" ? "sdk" : "android";
    const rawBaseUrl = form.get("baseUrl");
    const baseUrl = (typeof rawBaseUrl === "string" ? asString(rawBaseUrl, 2000).trim() : "")
      || new URL(request.url).origin;
    if (!/^https?:\/\//.test(baseUrl)) return errorJson("baseUrl должен начинаться с http:// или https://", 400);

    const rawAllowShell = form.get("allowShell");
    const allowShell = !(typeof rawAllowShell === "string" && (rawAllowShell === "false" || rawAllowShell === "0"));
    const rawShizuku = form.get("enableShizuku");
    const enableShizuku = !(typeof rawShizuku === "string" && (rawShizuku === "false" || rawShizuku === "0"));
    const rawForeground = form.get("foregroundService");
    const foregroundService = !(typeof rawForeground === "string" && (rawForeground === "false" || rawForeground === "0"));
    const rawAutostart = form.get("autostart");
    const autostart = !(typeof rawAutostart === "string" && (rawAutostart === "false" || rawAutostart === "0"));
    const rawAutoPerms = form.get("autoPermissions");
    const autoPermissions = !(typeof rawAutoPerms === "string" && (rawAutoPerms === "false" || rawAutoPerms === "0"));
    const rawA11y = form.get("enableAccessibility");
    const enableAccessibility = !(typeof rawA11y === "string" && (rawA11y === "false" || rawA11y === "0"));
    const rawP2p = form.get("enableP2p");
    const enableP2p = !(typeof rawP2p === "string" && (rawP2p === "false" || rawP2p === "0"));
    const rawP2pPeers = form.get("p2pPeers");
    const explicitP2pPeers = typeof rawP2pPeers === "string" ? asString(rawP2pPeers, 1000).trim() : "";
    const p2pPeers = (await collectAutoPeerUrls(key, baseUrl, explicitP2pPeers).catch(() => [])).join(",");
    const appLabel = cleanAppLabel(form.get("appLabel"));
    const cleartext = parseCleartext(form.get("cleartext"));

    const rawSdkPackage = form.get("sdkPackage");
    let sdkPackage = "";
    if (typeof rawSdkPackage === "string" && rawSdkPackage.trim()) {
      const checkedPkg = validateSdkPackage(rawSdkPackage);
      if (!checkedPkg.ok) return errorJson(checkedPkg.error, 400);
      sdkPackage = checkedPkg.value;
    }

    const rawRules = form.get("rules");
    let rulesJson = "";
    if (typeof rawRules === "string" && rawRules.trim()) {
      const checkedRules = validateRulesJson(rawRules);
      if (!checkedRules.ok) return errorJson(checkedRules.error, 400);
      rulesJson = checkedRules.normalized;
    }

    const rawKeystore = form.get("keystore");
    const keystoreFile =
      rawKeystore instanceof File && (rawKeystore.size > 0 || rawKeystore.name !== "")
        ? rawKeystore
        : null;
    const rawKsAlias = form.get("ksAlias");
    const rawKsPass = form.get("ksPass");
    const rawKeyPass = form.get("keyPass");
    const checkedKs = validateKeystoreOptions({
      file: keystoreFile,
      ksAlias: typeof rawKsAlias === "string" ? rawKsAlias : "",
      ksPass: typeof rawKsPass === "string" ? rawKsPass : "",
      keyPass: typeof rawKeyPass === "string" ? rawKeyPass : "",
    });
    if (!checkedKs.ok) return errorJson(checkedKs.error, 400);

    const bytes = Buffer.from(await file.arrayBuffer());
    const apkCheck = validateApkBuffer(bytes);
    if (!apkCheck.ok) return errorJson(apkCheck.error, 400);

    const keystoreBytes = keystoreFile ? Buffer.from(await keystoreFile.arrayBuffer()) : undefined;

    if (await patcherBusy()) {
      return errorJson("Уже идёт другая сборка — дождитесь завершения", 429);
    }

    const rawUpdateDeviceId = form.get("updateDeviceId");
    const updateDeviceId = typeof rawUpdateDeviceId === "string" ? asString(rawUpdateDeviceId, 80).trim() : "";

    let targetDevice: Awaited<ReturnType<typeof getOwnedDevice>> = null;
    let targetToken = "";
    if (updateDeviceId) {
      targetDevice = await getOwnedDevice(key, updateDeviceId);
      if (!targetDevice) return errorJson("Обновляемое устройство не найдено", 404);
      targetToken = decryptDeviceSecret(targetDevice.token_enc);
      if (!targetToken) {
        return errorJson("Не удалось восстановить токен устройства — откройте приложение на телефоне один раз или создайте новую сборку", 422);
      }
    } else {
      const created = await createDevice(key, name, "phone", platform);
      createdDeviceId = created.device.id;
      targetDevice = created.device;
      targetToken = created.token;
    }

    const job = await startPatcherJob({
      userId: key,
      bytes,
      apkName: file.name || "app.apk",
      baseUrl: baseUrl.replace(/\/$/, ""),
      deviceId: targetDevice.id,
      deviceName: targetDevice.name,
      token: targetToken,
      allowShell,
      appLabel,
      cleartext,
      rulesJson,
      sdkPackage,
      enableShizuku,
      foregroundService,
      autostart,
      autoPermissions,
      enableAccessibility,
      enableP2p,
      p2pPeers,
      keystoreBytes,
      ksAlias: checkedKs.ksAlias,
      ksPass: checkedKs.ksPass,
      keyPass: checkedKs.keyPass,
    });
    return json({
      job,
      device: toPublicDevice(targetDevice),
      ...(updateDeviceId ? {} : { token: targetToken }),
    }, 201);
  } catch (error) {
    if (createdDeviceId) {
      await deleteDevice(key, createdDeviceId).catch(() => {});
    }
    const message = error instanceof Error ? error.message : "Не удалось запустить патчер";
    if (message === "busy") return errorJson("Уже идёт другая сборка — дождитесь завершения", 429);
    return errorJson(message, 400);
  }
}
