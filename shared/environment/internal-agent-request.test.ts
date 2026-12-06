import { afterEach, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", () => ({
  readFile: () =>
    Promise.resolve(
      JSON.stringify({
        appRoot: process.cwd(),
        origin: "http://127.0.0.1:3941",
      })
    ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ["http://127.0.0.1:3942", "http://127.0.0.1:3942"],
  [undefined, "http://127.0.0.1:3941"],
  ["https://remote.example", "http://127.0.0.1:3941"],
])(
  "dispatches to the local Eve host for EVE_BASE_URL=%s",
  async (base, origin) => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/test");
    vi.stubEnv("KERNEL_API_KEY", "test-kernel-key");
    vi.stubEnv("EVE_BASE_URL", base);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const { postInternalAgentRoute } = await import("./internal-agent-request");
    const route = "/eve/v1/dev/schedules/personal-dreaming";
    await postInternalAgentRoute(route, {});
    expect(fetch).toHaveBeenCalledWith(
      new URL(route, origin),
      expect.objectContaining({ method: "POST" })
    );
  }
);
