import { routeAuth } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuthSession } from "@db/services/auth/session";
import { isSessionOwned } from "@db/services/sessions";
import { authSessionFor } from "@tests/helpers/auth-session";

vi.mock(import("eve/channels/eve"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    eveChannel: vi.fn<typeof eveChannel>(original.eveChannel),
  };
});
vi.mock(import("@db/services/auth/session"), () => ({
  getAuthSession: vi.fn<typeof getAuthSession>(),
}));
vi.mock(import("@db/services/sessions"), () => ({
  isSessionOwned: vi.fn<typeof isSessionOwned>(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("EVE_DEV", "1");
  vi.stubEnv("OPENINSTINCT_AGENT_EVAL", "1");
  vi.mocked(getAuthSession).mockResolvedValue(null);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

async function authenticate(request: Request) {
  await import("@agent/channels/eve");
  const config = vi.mocked(eveChannel).mock.lastCall?.[0];
  if (!config) throw new Error("Eve channel did not register its auth policy.");
  return routeAuth(request, config.auth);
}

describe("local eval agent metadata access", () => {
  it.each([
    ["GET", "/eve/v1/info", true],
    ["POST", "/eve/v1/info", false],
    ["GET", "/eve/v1/health", false],
    ["POST", "/eve/v1/session", false],
  ] as const)(
    "scopes %s %s metadata access to %s",
    async (method, path, expected) => {
      const result = await authenticate(
        new Request(`http://localhost${path}`, { method })
      );

      expect(result).toMatchObject({
        authenticator: "local-dev",
        allowAgentInfo: expected,
        principalId: "better-auth:browser-benchmark",
        principalType: "user",
      });
    }
  );

  it.each([
    [undefined, "development", undefined],
    ["0", "development", undefined],
    ["1", "production", undefined],
    ["1", "development", "development"],
  ] as const)(
    "requires the local eval opt-in (flag %s, NODE_ENV %s, VERCEL_ENV %s)",
    async (flag, nodeEnv, vercelEnv) => {
      vi.stubEnv("OPENINSTINCT_AGENT_EVAL", flag);
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv("VERCEL_ENV", vercelEnv);

      const result = await authenticate(
        new Request("http://localhost/eve/v1/info")
      );

      expect(result).toMatchObject({ principalType: "user" });
      expect(result).not.toHaveProperty("allowAgentInfo", true);
    }
  );

  it("leaves signed-in users without agent metadata permission", async () => {
    vi.mocked(getAuthSession).mockResolvedValue(
      authSessionFor({
        id: "user-1",
        phoneNumber: "+12025550123",
        phoneNumberVerified: true,
      })
    );
    const result = await authenticate(
      new Request("http://localhost/eve/v1/info")
    );

    expect(result).toMatchObject({
      authenticator: "authjs",
      principalId: "better-auth:user-1",
      principalType: "user",
    });
    expect(result).not.toHaveProperty("allowAgentInfo", true);
  });

  it("still requires Eve to authenticate a local caller", async () => {
    const result = await authenticate(
      new Request("https://assistant.example/eve/v1/info")
    );

    expect(result).toBeInstanceOf(Response);
    expect(result).toHaveProperty("status", 401);
  });

  it("checks session ownership under the benchmark user's scope", async () => {
    vi.mocked(isSessionOwned).mockResolvedValue(true);
    const result = await authenticate(
      new Request("http://localhost/eve/v1/session/wrun_1/stream")
    );

    expect(isSessionOwned).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "better-auth:browser-benchmark" }),
      "wrun_1"
    );
    expect(result).toMatchObject({
      principalId: "better-auth:browser-benchmark",
      principalType: "user",
    });
    expect(result).not.toHaveProperty("allowAgentInfo", true);
  });
});
