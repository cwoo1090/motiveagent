import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchTelegramWithBrowserPreview } from "@agent/lib/telegram/browser-preview";
import { fetchTelegram } from "@agent/lib/telegram-transport";
import { readHandoffPreview } from "@agent/subagents/browser-agent/lib/image/preview";
import { telegramBrowserUrl } from "@db/services/telegram-browser-handoffs";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock(import("@agent/lib/telegram-transport"), () => ({
  fetchTelegram: vi.fn<typeof fetch>(),
}));
vi.mock(import("@agent/subagents/browser-agent/lib/image/preview"), () => ({
  readHandoffPreview: vi.fn<typeof readHandoffPreview>(),
}));
const photoId = "06ed8cf6-1d3c-4e4b-9736-cc828f47ff53";
const userId = "telegram:123";
const liveViewUrl = "https://live.kernel.sh/browser/live/private-test-session";
const caption =
  "예약 정보를 확인하려면 두 항목이 필요해요.\n\n• 투숙객 이름\n• 도착 시간\n\n이 채팅에 답장하거나 ‘브라우저 열기’를 눌러 입력해 주세요.";
const done = [{ text: "입력 완료", callback_data: "eve:3" }];
function launchUrl() {
  return telegramBrowserUrl({
    userId,
    rootSessionId: "root",
    expiresAt: Date.now() + 60000,
    liveViewUrl,
    previewFile: { id: photoId, browserSessionId: "browser-1" },
  });
}
function send(url: string, buttons: boolean) {
  return fetchTelegramWithBrowserPreview(
    "https://api.telegram.org/botfixture/sendMessage",
    {
      method: "POST",
      body: JSON.stringify({
        chat_id: "123",
        message_thread_id: 7,
        text: caption + "\n\n" + url,
        reply_markup: buttons
          ? { inline_keyboard: [done] }
          : { force_reply: true },
      }),
    }
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://app.example");
  vi.mocked(fetchTelegram).mockResolvedValue(
    Response.json({ ok: true, result: { message_id: 55 } })
  );
  vi.mocked(readHandoffPreview).mockResolvedValue({
    bytes: new Uint8Array([1, 2]),
    filename: "preview.png",
    mediaType: "image/png",
  });
});
afterEach(() => vi.unstubAllEnvs());

it.each([true, false])(
  "posts one scoped screenshot and Mini App button (native options %s)",
  async (buttons) => {
    const url = await launchUrl();
    expect(url).not.toContain(liveViewUrl);
    const response = await send(url, buttons);
    expect(await response.json()).toEqual({
      ok: true,
      result: { message_id: 55 },
    });
    expect(fetchTelegram).toHaveBeenCalledOnce();
    expect(readHandoffPreview).toHaveBeenCalledWith(
      accessScopeForUser(userId),
      "browser-1",
      photoId,
      undefined
    );
    const [endpoint, init] = vi.mocked(fetchTelegram).mock.calls[0] ?? [];
    expect(endpoint).toBe("https://api.telegram.org/botfixture/sendPhoto");
    const form = init?.body;
    if (!(form instanceof FormData))
      throw new Error("Expected uploaded screenshot");
    expect(form.get("photo")).toBeInstanceOf(Blob);
    expect(form.get("caption")).toBe(caption);
    expect(form.get("message_thread_id")).toBe("7");
    expect(form.get("reply_markup")).toBe(
      JSON.stringify({
        inline_keyboard: [
          [{ text: "브라우저 열기", web_app: { url } }],
          ...(buttons ? [done] : []),
        ],
      })
    );
  }
);

it("puts app confirmation in the chat ahead of the optional browser preview", async () => {
  const url = await telegramBrowserUrl({
    userId,
    rootSessionId: "root",
    expiresAt: Date.now() + 60000,
    liveViewUrl,
    externalApproval: true,
    previewFile: { id: photoId, browserSessionId: "browser-1" },
  });
  const button = { text: "인증 완료", callback_data: "eve:done" };
  const prompt =
    "인증 앱에서 승인해 주세요.\n\n승인 후 이 채팅에서 ‘인증 완료’를 눌러 주세요.";
  await fetchTelegramWithBrowserPreview(
    "https://api.telegram.org/botfixture/sendMessage",
    {
      method: "POST",
      body: JSON.stringify({
        chat_id: "123",
        text: prompt + "\n\n" + url,
        reply_markup: { inline_keyboard: [[button]] },
      }),
    }
  );
  const [endpoint, init] = vi.mocked(fetchTelegram).mock.calls[0] ?? [];
  expect(endpoint).toBe("https://api.telegram.org/botfixture/sendPhoto");
  if (!(init?.body instanceof FormData))
    throw Error("Expected a Telegram photo");
  expect(init.body.get("caption")).toBe(prompt);
  expect(init.body.get("reply_markup")).toBe(
    JSON.stringify({
      inline_keyboard: [
        [button],
        [{ text: "브라우저 열기", web_app: { url } }],
      ],
    })
  );
});

it("retains the Mini App button after Telegram rejects a photo", async () => {
  vi.mocked(fetchTelegram).mockResolvedValueOnce(
    new Response(null, { status: 400 })
  );
  const url = await launchUrl();
  await send(url, true);
  expect(vi.mocked(fetchTelegram).mock.calls.map((call) => call[0])).toEqual([
    "https://api.telegram.org/botfixture/sendPhoto",
    "https://api.telegram.org/botfixture/sendMessage",
  ]);
  const body = vi.mocked(fetchTelegram).mock.calls[1]?.[1]?.body;
  await expect(new Response(body).json()).resolves.toMatchObject({
    text:
      caption +
      "\n\n미리보기를 불러오지 못했어요. ‘브라우저 열기’에서 현재 화면을 볼 수 있어요.",
    reply_markup: {
      inline_keyboard: [[{ text: "브라우저 열기", web_app: { url } }], done],
    },
  });
});
