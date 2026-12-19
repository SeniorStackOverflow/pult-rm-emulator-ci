import { errorJson } from "@/lib/viewer";

export const dynamic = "force-dynamic";

export async function POST() {
  return errorJson("Регистрация закрыта", 404);
}

export async function GET() {
  return errorJson("Регистрация закрыта", 404);
}
