import { readTemporaryBrowserImage } from "@shared/browser/temporary-image";
import { z } from "zod";
import { getAuthSession } from "@db/services/auth/session";
import { readReadyBrowserImageArtifact } from "@db/services/browser-images";
import { accessScopeForUser } from "@shared/identity/access-scope";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: RouteContext<"/artifacts/[artifactId]">
) {
  const session = await getAuthSession(request.headers);
  const parsedId = z.uuid().safeParse((await context.params).artifactId);
  if (!session || !parsedId.success) return notFound();

  const scope = accessScopeForUser(`better-auth:${session.user.id}`);
  const artifact = await readReadyBrowserImageArtifact(scope, parsedId.data);
  if (!artifact?.filename || !artifact.mediaType || !artifact.contentHash)
    return notFound();
  const bytes = await readTemporaryBrowserImage(artifact, request.signal);
  if (!bytes) return notFound();

  const headers = privateImageHeaders();
  const etag = `"${artifact.contentHash}"`;
  headers.set("etag", etag);
  if (request.headers.get("if-none-match") === etag)
    return new Response(null, { headers, status: 304 });

  headers.set("content-length", String(bytes.byteLength));
  headers.set("content-type", artifact.mediaType);
  headers.set("content-disposition", contentDisposition(artifact.filename));
  return new Response(bytes, { headers });
}

function notFound() {
  return new Response("Not found", {
    headers: privateImageHeaders(),
    status: 404,
  });
}

function privateImageHeaders() {
  return new Headers({
    "cache-control": "private, max-age=3600",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
}

function contentDisposition(filename: string) {
  const ascii = filename.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
