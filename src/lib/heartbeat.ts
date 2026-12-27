import { asBool, asFloat, asInt, asRecord, asString } from "./validate";

export function parseHeartbeat(body: unknown) {
  const root = asRecord(body);
  const battery = asRecord(root.battery);
  const network = asRecord(root.network);
  const storage = asRecord(root.storage);
  const os = asRecord(root.os);
  const screen = asRecord(root.screen);
  const ram = asRecord(root.ram);
  const apps = asRecord(root.installedApps ?? root.apps);
  return {
    batteryPercent: asInt(battery.percent ?? root.batteryPercent, 0, 100),
    charging: asBool(battery.charging ?? root.charging),
    batteryTempC: asFloat(battery.tempC ?? root.batteryTempC, -50, 150),
    networkType: asString(network.type ?? root.networkType, 40) || null,
    networkDetail: asString(network.ssid ?? network.detail ?? root.networkDetail, 80) || null,
    storageFreeMb: asInt(storage.freeMb ?? root.storageFreeMb, 0, 10_000_000),
    storageTotalMb: asInt(storage.totalMb ?? root.storageTotalMb, 0, 10_000_000),
    screenWidth: asInt(screen.width ?? root.screenWidth, 1, 20_000),
    screenHeight: asInt(screen.height ?? root.screenHeight, 1, 20_000),
    ramFreeMb: asInt(ram.freeMb ?? root.ramFreeMb, 0, 10_000_000),
    ramTotalMb: asInt(ram.totalMb ?? root.ramTotalMb, 0, 10_000_000),
    model: asString(root.model, 80) || null,
    osName: asString(os.name ?? root.osName, 40) || null,
    osVersion: asString(os.version ?? root.osVersion, 40) || null,
    activeApp: asString(root.activeApp, 180) || null,
    appsCount: asInt(apps.count ?? root.appsCount, 0, 10_000),
    appsSummary: asString(apps.summary ?? root.appsSummary, 1000) || null,
    clipboardText: asString(root.clipboard ?? root.clipboardText, 8000) || null,
    ipAddress: asString(network.ip ?? root.ipAddress ?? root.ip, 80) || null,
    p2pEndpoint: asString(root.p2pEndpoint ?? network.p2pEndpoint, 240) || null,
    capabilities: Array.isArray(root.capabilities)
      ? root.capabilities
          .filter((item): item is string => typeof item === "string")
          .map((item) => asString(item, 40))
          .filter(Boolean)
          .slice(0, 30)
          .join(",")
      : asString(root.capabilities, 400) || null,
    agentVersion: asString(root.agentVersion, 40) || null,
    hostPackage: asString(root.hostPackage, 180) || null,
  };
}
