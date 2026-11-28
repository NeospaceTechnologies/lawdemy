import { db } from "@/lib/db";
import { fail } from "@/lib/http";
import { getCurrentUser } from "@/lib/auth/session";
import { activeEnrollment } from "@/lib/learning";
import { storage } from "@/lib/storage";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Serves uploaded media with access rules. Images (thumbnails, photos, post
 * attachments) are public; lesson videos need ownership, enrolment, or a preview
 * lesson. Production replaces this with signed, expiring CDN URLs (PRD 9).
 */
async function canView(assetId: string, kind: string, ownerId: string) {
  if (kind === "IMAGE") return true;
  const user = await getCurrentUser();
  if (user && user.id === ownerId) return true;
  const lessonSelect = { isPreview: true, module: { select: { course: { select: { id: true, status: true } } } } } as const;
  // Lesson resources follow the lesson's rules; other files (Q&A / community attachments) need any signed-in user.
  const lessons =
    kind === "FILE"
      ? (await db.lessonResource.findMany({ where: { assetId }, select: { lesson: { select: lessonSelect } } })).map((r) => r.lesson)
      : await db.lesson.findMany({ where: { videoAssetId: assetId }, select: lessonSelect });
  if (kind === "FILE" && lessons.length === 0) return !!user;
  for (const l of lessons) {
    const course = l.module.course;
    if (l.isPreview && course.status === "LIVE") return true;
    if (user && (await activeEnrollment(course.id, user.id))) return true;
  }
  return false;
}

export async function GET(req: Request, { params }: Ctx) {
  const asset = await db.mediaAsset.findUnique({ where: { id: (await params).id } });
  if (!asset || asset.status !== "READY") return fail(404, "NOT_FOUND", "File not found.");
  if (!(await canView(asset.id, asset.kind, asset.ownerId))) return fail(403, "FORBIDDEN", "You don’t have access to this file.");

  // Signed-read drivers: hand the browser a short-lived URL so bytes (and video range
  // requests) come straight from storage instead of through this function.
  const store = storage();
  if (store.signedReadUrl) {
    const url = await store.signedReadUrl(asset.storageKey, asset.kind === "FILE" ? asset.fileName : undefined);
    if (!url) return fail(404, "NOT_FOUND", "File not found.");
    return new Response(null, {
      status: 302,
      headers: { Location: url, "Cache-Control": asset.kind === "IMAGE" ? "public, max-age=1800" : "private, max-age=300" },
    });
  }

  const size = asset.sizeBytes;
  const range = req.headers.get("range");
  const m = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (m) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    const file = await storage().read(asset.storageKey, { start, end });
    if (!file) return fail(404, "NOT_FOUND", "File not found.");
    return new Response(file.stream, {
      status: 206,
      headers: {
        "Content-Type": asset.mime,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300",
      },
    });
  }
  const file = await storage().read(asset.storageKey);
  if (!file) return fail(404, "NOT_FOUND", "File not found.");
  return new Response(file.stream, {
    headers: {
      "Content-Type": asset.mime,
      "Content-Length": String(file.size),
      "Accept-Ranges": "bytes",
      "Cache-Control": asset.kind === "IMAGE" ? "public, max-age=3600" : "private, max-age=300",
      ...(asset.kind === "FILE" ? { "Content-Disposition": `attachment; filename="${asset.fileName.replace(/"/g, "")}"` } : {}),
    },
  });
}
