import { saveBrowserTitle } from "@/lib/browser-title-config";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  if (typeof body?.title !== "string" || body.title.length > 120 || /[\x00-\x1f\x7f]/.test(body.title)) {
    return Response.json({ error: "Expected a single-line title of at most 120 characters" }, { status: 400 });
  }
  const title = body.title.trim();
  await saveBrowserTitle(title);
  return Response.json({ title });
}
