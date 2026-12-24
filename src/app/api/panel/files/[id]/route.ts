import { contentDisposition } from "@/lib/panel-session";
import { getOwnedFile } from "@/lib/store";
import { requirePanel } from "@/lib/panel-auth";
import { errorJson } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const key = await requirePanel(request);
  if (key instanceof Response) return key;
  const { id } = await context.params;
  const file = await getOwnedFile(key, id);
  if (!file) return errorJson("Файл не найден", 404);
  const bytes = Buffer.from(file.content_b64, "base64");
  const inline = new URL(request.url).searchParams.get("inline") === "1";
  return new Response(bytes, {
    headers: {
      "content-type": file.mime || "application/octet-stream",
      "content-disposition": contentDisposition(file.name, inline),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
