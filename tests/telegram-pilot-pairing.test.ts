import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { motiveGreeting } from "@shared/chat/greeting";

function telegramUpdate(
  updateId: number,
  fromId: number,
  chatId: number,
  payload: string
) {
  return {
    update_id: updateId,
    message: {
      chat: { type: "private", id: chatId },
      from: { is_bot: false, id: fromId },
      text: `/start ${payload}`,
    },
  };
}

it.each([200, 503])(
  "commits the pairing and attempts one greeting across repeated starts (Telegram %i)",
  async (status) => {
    const folder = mkdtempSync(join(tmpdir(), "motive-pair-test-"));
    const file = join(folder, "state.json");
    const argv = process.argv;
    const previousExitCode = process.exitCode;
    const invite = "a".repeat(43);
    const expectedState = { botId: 9, userId: 321, offset: 4 };
    const attempts: { body: unknown; state: unknown }[] = [];
    try {
      process.argv = [...argv.slice(0, 2), "pair"];
      vi.stubEnv("TELEGRAM_BOT_TOKEN", "9:test-bot-token");
      vi.stubEnv("TELEGRAM_PILOT_STATE", file);
      vi.stubEnv("TELEGRAM_PILOT_INVITE", invite);
      vi.spyOn(process, "umask").mockReturnValue(0o077);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const errors = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "getMe":
            return Response.json({
              ok: true,
              result: {
                id: 9,
                username: "motivetesttestbot",
                is_bot: true,
              },
            });
          case "getWebhookInfo":
            return Response.json({ ok: true, result: { url: "" } });
          case "getUpdates":
            return Response.json({
              ok: true,
              result: [
                telegramUpdate(1, 12, 34, invite),
                telegramUpdate(2, 12, 12, "wrong-invite"),
                telegramUpdate(3, 321, 321, invite),
              ],
            });
          case "sendMessage":
            attempts.push({
              body: await new Response(init.body).json(),
              state: JSON.parse(readFileSync(file, "utf8")),
            });
            return Response.json({ ok: status === 200 }, { status });
          default:
            return new Response(null, { status: 400 });
        }
      });

      vi.resetModules();
      const { runTelegramPilot } =
        await import("../scripts/telegram-pilot/relay");
      await runTelegramPilot();
      await runTelegramPilot();
      expect(attempts).toEqual([
        { body: { chat_id: 321, text: motiveGreeting }, state: expectedState },
      ]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(expectedState);
      expect(process.exitCode).toBe(previousExitCode);
      expect(errors.mock.calls).toEqual(
        status === 503
          ? [
              [
                "Could not confirm greeting delivery. Send /start in the paired chat to see it.",
              ],
            ]
          : []
      );
    } finally {
      process.argv = argv;
      process.exitCode = previousExitCode;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(folder, { recursive: true, force: true });
    }
  }
);
