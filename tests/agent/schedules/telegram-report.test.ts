import { afterEach, expect, it, vi } from "vitest";
import {
  sendTelegramReport,
  TelegramDeliveryUncertain,
} from "@agent/lib/telegram-report";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function inputs() {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "fixture-token");
  return {
    deliveryId: "test-report",
    chatId: "123",
    topicId: 23,
    replyToMessageId: "7",
    texts: [
      "가".repeat(4095) +
        "🚀" +
        "가".repeat(1250) +
        " https://example.org/source",
    ],
    startAt: 0,
    beforePart: vi
      .fn<(i: number) => Promise<void>>()
      .mockResolvedValue(undefined),
    checkpoint: vi
      .fn<(n: number, message: number, text: string) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
}
it("resumes a rejected suffix in the original private topic and preserves every character and its source", async () => {
  const input = inputs();
  const send = vi.fn<typeof fetch>();
  send
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 424 } })
    )
    .mockResolvedValueOnce(
      Response.json({ ok: false, error_code: 500 }, { status: 500 })
    )
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 425 } })
    );
  vi.stubGlobal("fetch", send);
  await expect(sendTelegramReport(input)).rejects.toThrow("HTTP 500");
  expect(input.checkpoint).toHaveBeenCalledTimes(1);
  await expect(sendTelegramReport({ ...input, startAt: 1 })).resolves.toBe(
    "delivered"
  );
  const bodies = await Promise.all(
    send.mock.calls.map(([, init]) => new Response(init?.body).json())
  );
  expect(bodies[0]).toMatchObject({
    link_preview_options: { is_disabled: true },
    chat_id: "123",
    message_thread_id: 23,
    reply_parameters: { message_id: 7 },
  });
  expect(bodies[1]).toEqual(bodies[2]);
  const texts = input.checkpoint.mock.calls.map((c) => c[2]);
  expect(texts.every((t) => t.length <= 4096)).toBe(true);
  expect(texts.join("")).toBe(input.texts[0]);
  expect(texts[1]).toMatch(/^🚀/u);
});
it("delivers a labeled article link on the last line without a preview card", async () => {
  const input = inputs();
  input.texts = ["마감 시황이에요.\n\n[연합뉴스](https://example.org/article)"];
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 426 } })
    );
  vi.stubGlobal("fetch", send);
  await expect(sendTelegramReport(input)).resolves.toBe("delivered");
  await expect(
    new Response(send.mock.calls[0]?.[1]?.body).json()
  ).resolves.toMatchObject({
    text: "마감 시황이에요.\n\n연합뉴스",
    entities: [
      {
        type: "text_link",
        url: "https://example.org/article",
        offset: "마감 시황이에요.\n\n".length,
        length: 4,
      },
    ],
    link_preview_options: { is_disabled: true },
  });
});
it("renders and checkpoints scheduled sections with or without a public source link", async () => {
  const takeaway = "암젠(AMGN)이 460달러 구간 위에서 마감했어요.";
  const range = "11월 30일~12월 1일 장중 저점은 $463.87~$465.02였어요.";
  const closeNote = "마감 시세를 확인했어요. ".repeat(14).trim();
  const indicatorNote = "잠정 일봉을 기준으로 했어요. ".repeat(10).trim();
  const input = {
    ...inputs(),
    layout: "markdown-bubbles" as const,
    texts: [
      [
        takeaway,
        "## 정규장 마감",
        `- 종가 **$477.52**\n- ${range}\n- ${closeNote}`,
        "## 기술 지표",
        `- 20일선 $462.50\n- ${indicatorNote}`,
        "[AMGN 과거 시세](https://example.org/quote/AMGN/history) · [토스증권](https://tossinvest.com/) · https://openapi.tossinvest.com/api/v1/prices?symbols=AMGN",
      ].join("\n\n"),
    ],
  };
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 1 } })
    )
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }))
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 2 } })
    );
  vi.stubGlobal("fetch", send);
  await expect(sendTelegramReport(input)).rejects.toThrow("HTTP 500");
  await expect(sendTelegramReport({ ...input, startAt: 1 })).resolves.toBe(
    "delivered"
  );
  const bodies = await Promise.all(
    send.mock.calls.map(([, init]) => new Response(init?.body).json())
  );
  const firstText = `${takeaway}\n\n정규장 마감\n\n• 종가 $477.52\n\n• ${range}\n\n• ${closeNote}`;
  expect(bodies[0]).toMatchObject({
    text: firstText,
    entities: [
      {
        type: "bold",
        offset: takeaway.length + 2,
        length: "정규장 마감".length,
      },
      {
        type: "bold",
        offset: firstText.indexOf("$477.52"),
        length: "$477.52".length,
      },
    ],
  });
  const secondText = `기술 지표\n\n• 20일선 $462.50\n\n• ${indicatorNote}\n\nAMGN 과거 시세 · 토스증권 · 토스증권`;
  expect(bodies[1]).toMatchObject({
    text: secondText,
    entities: [
      { type: "bold", offset: 0, length: "기술 지표".length },
      {
        type: "text_link",
        url: "https://example.org/quote/AMGN/history",
        offset: secondText.indexOf("AMGN 과거 시세"),
        length: "AMGN 과거 시세".length,
      },
    ],
  });
  expect(bodies[2]).toEqual(bodies[1]);
  expect(input.checkpoint.mock.calls.map(([nextPart]) => nextPart)).toEqual([
    1, 2,
  ]);
});
it("exposes uncertain delivery on an interrupted transfer or missing positive receipt", async () => {
  const input = inputs();
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(Response.json({ ok: true }))
  );
  await expect(sendTelegramReport(input)).rejects.toBeInstanceOf(
    TelegramDeliveryUncertain
  );
  await expect(sendTelegramReport(input)).rejects.toBeInstanceOf(
    TelegramDeliveryUncertain
  );
  expect(input.checkpoint).not.toHaveBeenCalled();
});
it("checks the lease before an outbound request", async () => {
  const input = inputs();
  input.beforePart.mockRejectedValueOnce(new Error("expired"));
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", send);
  await expect(sendTelegramReport(input)).rejects.toThrow("expired");
  expect(send).not.toHaveBeenCalled();
});
