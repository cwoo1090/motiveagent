import { afterEach, expect, it, vi } from "vitest";
import {
  telegramBrowserUrl,
  readTelegramBrowserTicket,
} from "@db/services/telegram-browser-handoffs";
import { telegramMiniAppScope } from "@app/telegram/_lib/init-data";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { POST } from "./route";

vi.mock(import("@app/telegram/_lib/init-data"), () => ({
  telegramMiniAppScope: vi.fn<typeof telegramMiniAppScope>(),
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it("resolves the live browser only for the owner while its ticket is valid", async () => {
  vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://app.example");
  const liveViewUrl = "https://live.kernel.sh/browser/live/test";
  const userId = "telegram:123";
  const launchUrl = () =>
    telegramBrowserUrl({
      userId,
      rootSessionId: "test-session",
      liveViewUrl,
      expiresAt: Date.now() + 60_000,
    });
  const ticket = new URL(await launchUrl()).searchParams.get("ticket") ?? "";
  const request = () =>
    new Request("https://app.example/telegram/browser/session", {
      method: "POST",
      body: ticket,
    });
  vi.mocked(telegramMiniAppScope)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(accessScopeForUser("telegram:2"))
    .mockResolvedValueOnce(accessScopeForUser(userId));
  expect((await POST(request())).status).toBe(403);
  expect((await POST(request())).status).toBe(410);
  expect(await (await POST(request())).json()).toEqual({ url: liveViewUrl });
  vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + 120000);
  expect(await readTelegramBrowserTicket(ticket, userId)).toBeUndefined();
});
