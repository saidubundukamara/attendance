// Lecturer only: opens a submission file stored in R2 through a short-lived link.
import { isLecturer } from "@/lib/auth";
import { r2FileUrl } from "@/lib/r2";
import { isR2Id } from "@/lib/storage";

export async function GET(request: Request) {
  if (!(await isLecturer())) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!isR2Id(id) || id.startsWith("trash/")) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.redirect(await r2FileUrl(id), 302);
}
