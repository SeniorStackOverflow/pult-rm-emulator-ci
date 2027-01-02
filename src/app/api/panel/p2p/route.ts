import { requirePanel } from "@/lib/panel-auth";
import {
  addPeer,
  fetchAllRemoteDevices,
  getNodeConfig,
  listPeers,
  updateNodeConfig,
} from "@/lib/p2p";
import { listDevices, toPublicDevice } from "@/lib/store";
import { asBool, asRecord, asString, readJson } from "@/lib/validate";
import { errorJson, json } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const origin = new URL(request.url).origin;
  const [node, peers, devices, remoteDevices] = await Promise.all([
    getNodeConfig(key, origin),
    listPeers(key),
    listDevices(key),
    fetchAllRemoteDevices(key).catch(() => []),
  ]);
  const publicDevices = devices.map(toPublicDevice);
  return json({
    node,
    peers,
    devices: publicDevices,
    directDevices: publicDevices.filter((d) => Boolean(d.p2pEndpoint)),
    remoteDevices,
  });
}

export async function PUT(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const origin = new URL(request.url).origin;
    const node = await updateNodeConfig(
      key,
      {
        ...(body.nodeName !== undefined ? { nodeName: asString(body.nodeName, 60) } : {}),
        ...(body.publicUrl !== undefined ? { publicUrl: asString(body.publicUrl, 500) } : {}),
        ...(asBool(body.directEnabled) !== null ? { directEnabled: Boolean(body.directEnabled) } : {}),
        ...(asBool(body.relayFallback) !== null ? { relayFallback: Boolean(body.relayFallback) } : {}),
        ...(asBool(body.meshEnabled) !== null ? { meshEnabled: Boolean(body.meshEnabled) } : {}),
        ...(body.rotateSecret === true ? { rotateSecret: true } : {}),
      },
      origin,
    );
    return json({ node });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось сохранить настройки P2P";
    return errorJson(message, 400);
  }
}

export async function POST(request: Request) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  try {
    const body = asRecord(await readJson(request, 16_000));
    const peer = await addPeer(key, {
      inviteCode: asString(body.inviteCode, 2000),
      url: asString(body.url, 500),
      secret: asString(body.secret, 200),
      name: asString(body.name, 80),
    });
    return json({ peer }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось подключить P2P-узел";
    return errorJson(message, 400);
  }
}
