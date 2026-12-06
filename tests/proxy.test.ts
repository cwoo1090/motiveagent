import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { getAuthSession } from "@db/services/auth/session";
import { proxy } from "../proxy";

const auth = vi.hoisted(() => ({ getSession: vi.fn<typeof getAuthSession>() }));
vi.mock("@db/services/auth/session", () => ({
  getAuthSession: auth.getSession,
}));

describe("request proxy", () => {
  it.each([
    "/chart-assets/viewer.js",
    "/telegram/chart/ae94ee1e-71db-46f3-9572-c9ec00b0ca93/data",
    "/eve/v1/telegram",
  ])(
    "lets the Telegram route handle %s without a website session",
    async (path) => {
      const response = await proxy(
        new NextRequest(`https://example.com${path}`)
      );
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(auth.getSession).not.toHaveBeenCalled();
    }
  );
  it.each([
    ["/telegram/vault", "GET"],
    ["/telegram/vault", "HEAD"],
    ["/telegram/vault/submit/vault.connectExisting", "POST"],
    ["/telegram/vault/submit/vault.create", "POST"],
    ["/telegram/vault/submit/vault.import", "POST"],
    ["/telegram/browser", "GET"],
    ["/telegram/browser/session", "POST"],
    ["/telegram/schedule", "GET"],
    ["/telegram/schedule/items", "GET"],
    ["/telegram/schedule/items", "PATCH"],
  ])(
    "forwards the signed Mini App endpoint %s for %s",
    async (path, method) => {
      const response = await proxy(
        new NextRequest(`https://example.com${path}`, { method })
      );
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(auth.getSession).not.toHaveBeenCalled();
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    auth.getSession.mockResolvedValue(null);
  });

  it("lets the signed contact route validate provider downloads without a cookie", async () => {
    const response = await proxy(
      new NextRequest(
        "https://example.com/contacts/openinstinct.vcf?signature=opaque"
      )
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it.each([
    "/contacts/private.vcf",
    "/contacts/openinstinct.vcf/other",
    "/vault",
    "/charts/ae94ee1e-71db-46f3-9572-c9ec00b0ca93",
    "/charts/ae94ee1e-71db-46f3-9572-c9ec00b0ca93/studies/rsi",
  ])("keeps %s authenticated", async (path) => {
    const response = await proxy(new NextRequest(`https://example.com${path}`));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://example.com/sign-in?callbackUrl=${encodeURIComponent(path)}`
    );
  });

  it.each([
    ["/telegram/vault/submit/vault.connectExisting", "GET"],
    ["/telegram/vault/submit/vault.create", "GET"],
    ["/telegram/vault/submit/vault.delete", "POST"],
    ["/telegram/vault", "POST"],
    ["/telegram/browser/session", "GET"],
    ["/telegram/schedule", "PATCH"],
    ["/telegram/schedule/items", "POST"],
    ["/telegram/chart", "GET"],
    ["/telegram/chart", "HEAD"],
    ["/telegram/chart-assets/viewer.js", "GET"],
  ])("returns 404 for the old sample at %s with %s", async (path, method) => {
    const response = await proxy(
      new NextRequest(`https://example.com${path}`, { method })
    );
    expect(response.status).toBe(404);
    expect(auth.getSession).not.toHaveBeenCalled();
  });
});
