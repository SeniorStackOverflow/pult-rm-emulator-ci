import { getReadyUpdateForDevice, maybeScheduleAutoRebuildFromHeartbeat } from "@/lib/auto-update";
import { deviceUserId, requireDevice } from "@/lib/device-auth";
import { parseHeartbeat } from "@/lib/heartbeat";
import { collectAutoPeerUrls, ensureServerDiscoveryBeacon } from "@/lib/p2p";
import { onBridgeTargetsSynced, onDeviceHeartbeat } from "@/lib/scenario-engine";
import { applyHeartbeat, getOwnedDevice, insertEvent, syncBridgeTargets, type BridgeTarget } from "@/lib/store";
import { asBool, asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const device = await requireDevice(request);
  if (device instanceof Response) return device;
  try {
    const authHeader = request.headers.get("authorization") ?? "";
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const rawToken = bearerMatch ? bearerMatch[1] : null;
    const body = await readJson(request, 120_000);
    const parsedBeat = parseHeartbeat(body);
    await applyHeartbeat(device.id, { ...parsedBeat, rawToken });
    void onDeviceHeartbeat(device).catch(() => undefined);
    if (device.kind === "bridge") {
      const rawTargets = Array.isArray(asRecord(body).targets) ? (asRecord(body).targets as unknown[]) : [];
      const parsedTargets: BridgeTarget[] = [];
      for (const item of rawTargets.slice(0, 120)) {
        const row = asRecord(item);
        const platform = asString(row.platform, 12);
        const targetId = asString(row.targetId ?? row.id ?? row.udid ?? row.serial, 120);
        if (!targetId || (platform !== "ios" && platform !== "adb")) continue;
        parsedTargets.push({
          targetId,
          name: asString(row.name, 80) || targetId,
          platform,
          model: asString(row.model, 80) || null,
          osName: asString(row.osName, 40) || (platform === "ios" ? "iOS" : "Android"),
          osVersion: asString(row.osVersion, 40) || null,
          state: asString(row.state, 40) || null,
          companion: asString(row.companion, 120) || null,
          online: asBool(row.online) ?? true,
        });
      }
      parsedTargets.sort((a, b) => Number(b.online) - Number(a.online));
      const targets = parsedTargets.slice(0, 32);
      await syncBridgeTargets(device, targets);
      if (device.user_id) void onBridgeTargetsSynced(device.user_id, device.id).catch(() => undefined);
    }
    const root = asRecord(body);
    const events = Array.isArray(root.events) ? root.events.slice(0, 10) : [];
    for (const item of events) {
      const event = asRecord(item);
      const kind = asString(event.kind, 40);
      if (kind !== "clipboard" && kind !== "file" && kind !== "notification" && kind !== "system") continue;
      await insertEvent(
        deviceUserId(device),
        device.id,
        kind,
        asString(event.title, 120) || null,
        asString(event.body, 1000) || null,
        asRecord(event.payload),
      );
    }
    ensureServerDiscoveryBeacon();
    const userId = deviceUserId(device);
    const peers = await collectAutoPeerUrls(userId).catch(() => []);
    const freshDevice = (await getOwnedDevice(userId, device.id)) ?? device;
    const readyUpdate =
      freshDevice.auto_update !== false ? await getReadyUpdateForDevice(freshDevice).catch(() => null) : null;
    const sendUpdate =
      readyUpdate && readyUpdate.sdkBuild && readyUpdate.sdkBuild !== (freshDevice.agent_version ?? "")
        ? readyUpdate
        : null;
    if (!sendUpdate) {
      maybeScheduleAutoRebuildFromHeartbeat(freshDevice, new URL(request.url).origin);
    }
    return json({
      ok: true,
      deviceId: device.id,
      serverTime: new Date().toISOString(),
      peers,
      ...(sendUpdate ? { update: sendUpdate } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "bad_request";
    if (message === "payload_too_large") return errorJson("Слишком большой запрос", 413);
    return errorJson("Некорректный heartbeat", 400);
  }
}
