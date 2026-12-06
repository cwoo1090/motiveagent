import { expect, it, vi } from "vitest";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { deliverTelegramOnce } from "@db/services/telegram-deliveries";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  buildChartSnapshot,
  candleSource,
} from "@shared/telegram-chart/contract";
import type { renderChartPreview } from "./render-chart";
import { postTelegramText } from "./chart-preview";

// This test exercises receipts and retries. The scheduled delivery integration
// renders the real Mini App in Chromium and checks the resulting PNG upload.
vi.mock(import("./render-chart"), () => ({
  renderChartPreview: vi
    .fn<typeof renderChartPreview>()
    .mockResolvedValue(Buffer.from("preview")),
}));

vi.mock(import("@db/services/price-charts"), async (original) => ({
  ...(await original()),
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(),
}));
vi.mock(import("@db/services/telegram-deliveries"), async (original) => ({
  ...(await original()),
  deliverTelegramOnce: vi.fn<typeof deliverTelegramOnce>(),
}));

it("resumes a long chart reply without posting the confirmed preview or truncating text", async () => {
  const at = "2026-01-02T00:00:00.000Z";
  const id = "6a3ee4ad-b039-46ce-a875-1d554dd1ac23";
  const chart = buildChartSnapshot({
    symbol: "005930",
    name: "삼성전자",
    unit: "KRW",
    interval: "1d",
    timeZone: "Asia/Seoul",
    period: { kind: "latest", count: 1 },
    complete: true,
    visibleFrom: at,
    from: null,
    through: null,
    movingAverages: [],
    source: candleSource,
    candles: [{ at, open: 100, high: 100, low: 100, close: 100, volume: 0 }],
  });
  vi.mocked(readWorkspacePriceChart).mockResolvedValue(chart);
  const once = vi.mocked(deliverTelegramOnce);
  once
    .mockImplementationOnce(async (_chat, _key, post) => post())
    .mockResolvedValueOnce("701");
  const text = "가".repeat(1025);
  const button = {
    inline_keyboard: [
      [
        {
          text: "차트 열기",
          web_app: { url: "https://example.org/telegram/chart/" + id },
        },
      ],
    ],
  };
  const body = {
    chat_id: "123",
    message_thread_id: 17,
    text,
    reply_markup: button,
  };
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 701 } })
    )
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 429 }))
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 702 } })
    );
  const post = () =>
    postTelegramText(
      send,
      "fixture",
      body,
      AbortSignal.timeout(3000),
      id,
      "task:one:preview"
    );
  expect((await post()).status).toBe(429);
  expect((await post()).ok).toBe(true);
  expect(readWorkspacePriceChart).toHaveBeenCalledWith(
    accessScopeForUser("telegram:123"),
    id
  );
  expect(once.mock.calls.map(([chat, key]) => [chat, key])).toEqual([
    ["123", "task:one:preview"],
    ["123", "task:one:preview"],
  ]);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    "https://api.telegram.org/botfixture/sendPhoto",
    "https://api.telegram.org/botfixture/sendMessage",
    "https://api.telegram.org/botfixture/sendMessage",
  ]);
  const photo = send.mock.calls[0]?.[1]?.body;
  if (!(photo instanceof FormData)) throw new Error("Expected a chart photo.");
  expect(photo.get("caption")).toBe("삼성전자");
  expect(photo.get("reply_markup")).toBe(JSON.stringify(button));
  await expect(
    new Response(send.mock.calls[2]?.[1]?.body).json()
  ).resolves.toEqual({ chat_id: "123", message_thread_id: 17, text });
});
