import { NextResponse, type NextRequest } from "next/server";
import { isTelegramGoogleCallback } from "@shared/google-workspace/telegram-callback";
import { getAuthSession } from "@db/services/auth/session";

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (
    ((request.method === "HEAD" || request.method === "GET") &&
      (pathname === "/telegram/vault" ||
        pathname === "/telegram/schedule" ||
        pathname === "/telegram/browser")) ||
    ((request.method === "GET" || request.method === "PATCH") &&
      pathname === "/telegram/schedule/items") ||
    (request.method === "POST" &&
      (pathname === "/telegram/browser/session" ||
        pathname === "/telegram/vault/submit/vault.connectExisting" ||
        pathname === "/telegram/vault/submit/vault.create" ||
        pathname === "/telegram/vault/submit/vault.import")) ||
    (request.method === "GET" && isTelegramGoogleCallback(request.nextUrl)) ||
    pathname === "/eve/v1/telegram" ||
    pathname.startsWith("/telegram/chart/") ||
    pathname.startsWith("/chart-assets/")
  ) {
    return NextResponse.next();
  }
  if (pathname.startsWith("/telegram/")) {
    return new NextResponse(null, { status: 404 });
  }
  if (
    pathname === "/sign-in" ||
    // The contact route verifies its signed URL; Linq downloads without cookies.
    pathname === "/contacts/openinstinct.vcf" ||
    pathname.startsWith("/api/auth/") ||
    pathname === "/eve/v1/health" ||
    pathname.startsWith("/internal/scheduled-run/") ||
    pathname === "/eve/v1/dev/schedules/dynamic"
  ) {
    return NextResponse.next();
  }

  if (await getAuthSession(request.headers)) return NextResponse.next();

  const signInUrl = new URL("/sign-in", request.url);
  signInUrl.searchParams.set(
    "callbackUrl",
    `${request.nextUrl.pathname}${request.nextUrl.search}`
  );
  return NextResponse.redirect(signInUrl);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|fonts|favicon.ico|icon\\.svg$|apple-icon\\.png$|opengraph-image\\.png$).*)",
  ],
};
