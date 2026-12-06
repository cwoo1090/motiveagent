import { z } from "zod";
import { getAuthSession } from "@db/services/auth/session";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  loadComparisonPng,
  findComparisonImage,
} from "@db/services/comparison-images";
import { renderComparisonImage } from "@db/services/comparison-image/render";

export const runtime = "nodejs";
export async function GET(
  request: Request,
  context: RouteContext<"/comparison-images/[imageId]">
) {
  const session = await getAuthSession(request.headers);
  const { imageId } = await context.params;
  const headers = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (!session) return new Response(null, { status: 404, headers });
  const scope = accessScopeForUser(`better-auth:${session.user.id}`);
  const params = new URL(request.url).searchParams;
  const sessionParam = params.get("session"),
    callParam = params.get("call");
  const id =
    imageId === "issued" &&
    sessionParam &&
    sessionParam.length <= 256 &&
    callParam &&
    callParam.length <= 256
      ? await findComparisonImage(scope, sessionParam, callParam)
      : z.uuidv4().safeParse(imageId).data;
  if (!id) return new Response(null, { status: 404, headers });
  const row = await loadComparisonPng(scope, id);
  if (!row) return new Response(null, { status: 404, headers });
  let png = row.png;
  if (!png) {
    try {
      await renderComparisonImage(scope, id);
      png = (await loadComparisonPng(scope, id))?.png ?? null;
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }
  return png
    ? new Response(new Uint8Array(Buffer.from(png, "base64")), {
        headers: { ...headers, "Content-Type": "image/png" },
      })
    : new Response(null, {
        status: 202,
        headers: { ...headers, "Retry-After": "1" },
      });
}
