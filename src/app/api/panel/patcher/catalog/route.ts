import { isAllowedApkDownloadUrl, isValidPackageName, searchApkCatalog } from "@/lib/apk-catalog";
import { requirePanel } from "@/lib/panel-auth";
import {
  patcherAvailable,
  startRemotePatcherJob,
  validateRulesJson,
  validateSdkPackage,
  type PatcherCleartextMode,
} from "@/lib/patcher-jobs";
import { collectAutoPeerUrls } from "@/lib/p2p";
import { decryptDeviceSecret } from "@/lib/secret-box";
import { createDevice, deleteDevice, getOwnedDevice, toPublicDevice } from "@/lib/store";
import { asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;

  const q = (new URL(request.url).searchParams.get("q") || "").trim();
  if (q.length < 2 || q.length > 80) {
    return errorJson("Введите название приложения или package ID (от 2 до 80 символов)", 400);
  }
  try {
    const items = await searchApkCatalog(q);
    return json({ query: q, items });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Не удалось выполнить поиск по каталогу";
    return errorJson(message, 502);
  }
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;

  let createdDeviceId = "";
  try {
    const body = asRecord(await readJson(request, 64_000));
    const packageName = asString(body.packageName, 160).trim();
    if (!isValidPackageName(packageName)) {
      return errorJson("Некорректный package ID приложения", 400);
    }

    const fallbackUrl = asString(body.fallbackUrl, 1000).trim();
    if (fallbackUrl && !isAllowedApkDownloadUrl(fallbackUrl)) {
      return errorJson("Недопустимый URL резервного источника APK", 400);
    }

    const appName = asString(body.appName, 80).trim() || packageName;
    const name = asString(body.name, 80).trim() || appName;
    const baseUrl = asString(body.baseUrl, 2000).trim() || new URL(request.url).origin;
    if (!/^https?:\/\//.test(baseUrl)) {
      return errorJson("baseUrl должен начинаться с http:// или https://", 400);
    }

    const allowShell = body.allowShell !== false;
    const enableShizuku = body.enableShizuku !== false;
    const foregroundService = body.foregroundService !== false;
    const autostart = body.autostart !== false;
    const autoPermissions = body.autoPermissions !== false;
    const enableAccessibility = body.enableAccessibility !== false;
    const enableP2p = body.enableP2p !== false;
    const explicitP2pPeers = asString(body.p2pPeers, 1000).trim();
    const p2pPeers = (await collectAutoPeerUrls(key, baseUrl, explicitP2pPeers).catch(() => [])).join(",");
    const appLabel = asString(body.appLabel, 60).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    const rawCleartext = asString(body.cleartext, 10);
    const cleartext: PatcherCleartextMode =
      rawCleartext === "on" || rawCleartext === "off" || rawCleartext === "auto"
        ? rawCleartext
        : "auto";

    let sdkPackage = "";
    const rawSdkPkg = asString(body.sdkPackage, 80).trim();
    if (rawSdkPkg) {
      const checkedPkg = validateSdkPackage(rawSdkPkg);
      if (!checkedPkg.ok) return errorJson(checkedPkg.error, 400);
      sdkPackage = checkedPkg.value;
    }

    let rulesJson = "";
    const rawRules = typeof body.rules === "string" ? body.rules.trim() : "";
    if (rawRules) {
      const checkedRules = validateRulesJson(rawRules);
      if (!checkedRules.ok) return errorJson(checkedRules.error, 400);
      rulesJson = checkedRules.normalized;
    }

    const env = await patcherAvailable();
    if (!env.ready) {
      return errorJson("Окружение сборки на сервере ещё не готово (проверьте Java/JDK/инструменты)", 503);
    }

    const updateDeviceId = asString(body.updateDeviceId, 80).trim();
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
      const created = await createDevice(key, name, "phone", "sdk");
      createdDeviceId = created.device.id;
      targetDevice = created.device;
      targetToken = created.token;
    }

    const job = await startRemotePatcherJob({
      userId: key,
      packageName,
      appName,
      fallbackUrl,
      baseUrl,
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
    });

    return json({ job, device: toPublicDevice(targetDevice) }, 201);
  } catch (err) {
    if (createdDeviceId) {
      await deleteDevice(key, createdDeviceId).catch(() => {});
    }
    const message = err instanceof Error ? err.message : "Не удалось запустить загрузку и патч";
    if (message === "busy") {
      return errorJson("Сейчас уже идёт другая сборка — дождитесь её завершения или отмените", 409);
    }
    if (message === "payload_too_large") {
      return errorJson("Слишком большой запрос", 413);
    }
    return errorJson(message, 400);
  }
}
