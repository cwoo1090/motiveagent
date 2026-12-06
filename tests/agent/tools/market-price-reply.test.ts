import { accessScopeForUser } from "@shared/identity/access-scope";
import { completedTelegramReply } from "@agent/lib/telegram-reply";
import { viewOf } from "@tests/helpers/session-view";
import type { Fact, JsonObject } from "eve/events";
import type * as EveTools from "eve/tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  evaluateDynamic,
  isExecutableTool,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import { marketPriceAnswer } from "@shared/chat/market-price-reply";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock(import("@shared/environment"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    env: {
      ...actual.env,
      MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
      MARKET_QUOTE_GATEWAY_TOKEN: "test",
      MARKET_QUOTE_CLIENT_ID: "test",
      MARKET_QUOTE_CLIENT_SECRET: "test",
    },
  };
});
import quote from "@agent/tools/get_market_quote";
import candles from "@agent/tools/get_market_candles";

const user = {
  principalType: "user" as const,
  principalId: "user",
  authenticator: "authjs",
  attributes: { workspaceId: "workspace" },
};
const web = toolContextFor({ auth: { current: user, initiator: user } });
const worker = { ...user, authenticator: "chat-task-worker" };
const task = toolContextFor({
  auth: { current: worker, initiator: worker },
  channel: { kind: "channel:chat-task", metadata: {} },
});
const fetchMarket = vi.fn<typeof fetch>();
const day = "2025-08-15";
const range = { kind: "dates" as const, from: day, through: day };
const now = "2025-08-18T09:55:00-04:00";
function current(at: string | null) {
  return Response.json({
    result: [
      { symbol: "NVDA", currency: "USD", lastPrice: "180.1234", timestamp: at },
    ],
  });
}
function bar(at: string) {
  return Response.json({
    result: {
      candles: [
        {
          timestamp: at,
          currency: "USD",
          openPrice: "100",
          highPrice: "122",
          lowPrice: "99",
          closePrice: "121.25",
          volume: "20",
        },
      ],
      nextBefore: null,
    },
  });
}
beforeEach(() => {
  fetchMarket.mockReset();
  vi.stubGlobal("fetch", fetchMarket);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("ends a main WebChat lookup with the exchange time, intact quote precision, unit and verified provider", async () => {
  const lookup = await evaluateDynamic(
    quote,
    dynamicContextFor({ auth: web.session.auth })
  );
  if (!isExecutableTool(lookup) || !(lookup.endsTurn instanceof Function))
    throw new Error("Missing quote tool");
  const input = { query: "NVDA", reply_language: "en", cite_source: true };
  fetchMarket.mockResolvedValueOnce(current("2025-08-18T09:52:00-04:00"));
  const output = await lookup.execute(input, web);
  expect(await lookup.endsTurn(output)).toBe(true);
  const { webChatPriceReply: text } = marketPriceAnswer.parse(output);
  expect(text).toContain("2025-08-18 09:52:00");
  expect(text).toMatch(/GMT[-−]4/u);
  expect(text).toContain("**180.1234 USD**");
  expect(text).toContain(
    "[Toss Securities](https://openapi.tossinvest.com/api/v1/prices?symbols=NVDA)"
  );
  for (const [args, ctx, at] of [
    [input, task, now],
    [{ ...input, showWhileWorking: true }, web, now],
    [input, web, null],
    [input, web, "2025-08-20T10:00:00Z"],
  ] as const) {
    fetchMarket.mockResolvedValueOnce(current(at));
    // oxlint-disable-next-line no-await-in-loop -- Each case consumes its own upstream response.
    const result = await lookup.execute(args, ctx);
    expect(lookup.endsTurn(result)).toBe(false);
  }
});
it("ends only a complete past single-date daily close; today's unfinalized price, multi-day and worker reads stay ordinary", async () => {
  const lookup = await evaluateDynamic(
    candles,
    dynamicContextFor({ auth: web.session.auth })
  );
  if (!isExecutableTool(lookup) || !(lookup.endsTurn instanceof Function))
    throw new Error("Missing candle tool");
  const input = {
    query: "NVDA",
    interval: "1d",
    period: range,
    reply_language: "ko",
  };
  const historic = day + "T00:00:00-04:00";
  fetchMarket.mockResolvedValueOnce(bar(historic));
  const output = await lookup.execute(input, web);
  expect(await lookup.endsTurn(output)).toBe(true);
  const text = marketPriceAnswer.parse(output).webChatPriceReply;
  expect(text).toContain("2025-08-15 조정 종가");
  expect(text).toContain("**121.25 USD**");
  expect(text).not.toContain("토스증권");
  expect(text).not.toContain("https://");
  const today = "2025-08-18";
  for (const [args, ctx, at] of [
    [{ ...input, period: { ...range, from: today, through: today } }, web, now],
    [{ ...input, period: { ...range, from: "2025-08-14" } }, web, historic],
    [input, task, historic],
    [input, web, now],
  ] as const) {
    fetchMarket.mockResolvedValueOnce(bar(at));
    // oxlint-disable-next-line no-await-in-loop -- Every case pairs its response with a different input date or caller.
    const result = await lookup.execute(args, ctx);
    expect(lookup.endsTurn(result)).toBe(false);
  }
});

it("renders Korean won prices without naming the source by default and preserves that source in the verified output", async () => {
  const lookup = await evaluateDynamic(
    quote,
    dynamicContextFor({ auth: web.session.auth })
  );
  if (!isExecutableTool(lookup)) throw new Error("Missing quote tool");
  fetchMarket.mockResolvedValueOnce(
    Response.json({
      result: [
        {
          symbol: "005930",
          currency: "KRW",
          lastPrice: "53700",
          timestamp: now,
        },
      ],
    })
  );
  const output = await lookup.execute(
    { query: "삼성전자", reply_language: "ko" },
    web
  );
  const text = marketPriceAnswer.parse(output).webChatPriceReply;
  expect(text).toContain("**53,700원**");
  expect(text).not.toContain("토스증권");
  expect(text).not.toContain("https://");
  expect(output).toMatchObject({ source: { title: "토스증권" } });
});
it("supports an unrounded number or the exchange-local date and price and preserves a requested percent change for synthesis", async () => {
  const lookup = await evaluateDynamic(
    quote,
    dynamicContextFor({ auth: web.session.auth })
  );
  if (!isExecutableTool(lookup) || !(lookup.endsTurn instanceof Function))
    throw new Error("Missing quote tool");
  const beforeMidnightInNewYork = "2025-08-18T00:30:00Z";
  fetchMarket.mockResolvedValueOnce(current(beforeMidnightInNewYork));
  const number = await lookup.execute(
    { query: "NVDA", reply_format: "number" },
    web
  );
  expect(marketPriceAnswer.parse(number).webChatPriceReply).toBe("180.1234");
  fetchMarket.mockResolvedValueOnce(current(beforeMidnightInNewYork));
  const dated = await lookup.execute(
    { query: "NVDA", reply_format: "date_price" },
    web
  );
  expect(marketPriceAnswer.parse(dated).webChatPriceReply).toBe(
    "2025-08-17 · 180.1234 USD"
  );
  fetchMarket
    .mockResolvedValueOnce(current(beforeMidnightInNewYork))
    .mockResolvedValueOnce(bar("2025-08-15T00:00:00-04:00"));
  const change = await lookup.execute(
    { query: "NVDA", includeChange: true, reply_format: "number" },
    web
  );
  expect(await lookup.endsTurn(change)).toBe(false);
  expect(change).toHaveProperty("changePercent");
});
it("delivers only the requested historical date and close while retaining the original source", async () => {
  const lookup = await evaluateDynamic(
    candles,
    dynamicContextFor({ auth: web.session.auth })
  );
  if (!isExecutableTool(lookup)) throw new Error("Missing candle tool");
  fetchMarket.mockResolvedValueOnce(bar(day + "T00:00:00-04:00"));
  const out = await lookup.execute(
    {
      query: "NVDA",
      interval: "1d",
      period: range,
      reply_format: "date_price",
    },
    web
  );
  const ready = marketPriceAnswer.parse(out);
  expect(ready.webChatPriceReply).toBe("2025-08-15 · 121.25 USD");
  expect(out).toMatchObject({
    source: { url: "https://developers.tossinvest.com/docs/market-data" },
  });
  expect(ready.webChatPriceLabel).toContain("NVDA");
});

function telegramContext() {
  const scope = accessScopeForUser("telegram:123");
  const principal = {
    principalId: scope.userId,
    authenticator: "telegram-pilot",
    principalType: "user" as const,
    attributes: {
      workspaceId: scope.workspaceId,
      conversationChannel: "telegram",
      telegramInviteUserId: "123",
    },
  };
  const options = {
    auth: { current: principal, initiator: principal },
    channel: { kind: "channel:telegram" as const, metadata: {} },
  };
  return {
    request: dynamicContextFor(options),
    execution: toolContextFor(options),
  };
}

function settledPriceTurn(output: JsonObject, otherTools: string[] = []) {
  const scope = { turnId: "turn-1", runId: "run-1" };
  const { turnId, runId } = scope;
  const facts: Fact[] = [
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId: "incoming" }, follows: null },
    },
    { type: "model.requested", data: { runId, owner: { turnId } } },
  ];
  for (const name of ["get_market_quote", ...otherTools]) {
    facts.push(
      {
        type: "call.requested",
        scope,
        data: {
          callId: name,
          owner: { runId },
          capability: { kind: "tool", name },
        },
      },
      {
        type: "call.settled",
        scope,
        data: {
          callId: name,
          outcome: "completed",
          output:
            name === "get_market_quote" ? output : { status: "completed" },
        },
      }
    );
  }
  facts.push(
    {
      type: "model.settled",
      data: { runId, outcome: "completed", finishReason: "tool-calls" },
    },
    { type: "turn.settled", data: { turnId, outcome: "completed", reply: [] } }
  );
  return completedTelegramReply(viewOf([facts]), turnId);
}

it("delivers a verified standalone Telegram price once as plain text, while mixed research keeps the normal answer path", async () => {
  const { request, execution } = telegramContext();
  const lookup = await evaluateDynamic(quote, request);
  if (!isExecutableTool(lookup) || !(lookup.endsTurn instanceof Function))
    throw new Error("Missing quote tool");
  fetchMarket.mockImplementation(async () =>
    current("2025-08-18T09:50:00-04:00")
  );
  const asked = { query: "NVDA", reply_language: "ko", cite_source: true };
  const output = await lookup.execute(asked, execution);
  const receipt = marketPriceAnswer.parse(output);
  expect(lookup.endsTurn(output)).toBe(true);
  expect(receipt.webChatPriceReply).toContain("180.1234 USD");
  expect(receipt.webChatPriceReply).toContain("2025-08-18 09:50:00");
  expect(receipt.webChatPriceReply).toContain("https://");
  expect(receipt.webChatPriceReply).not.toMatch(/\*\*|\]\(/u);
  expect(settledPriceTurn(receipt)).toEqual({
    text: receipt.webChatPriceReply,
  });
  expect(settledPriceTurn(receipt, ["exa_search"])).toBeNull();
  const needsInterpretation = await lookup.execute(
    { query: "NVDA" },
    execution
  );
  expect(lookup.endsTurn(needsInterpretation)).toBe(false);
});

it("honors a Telegram number-only close, retaining the model round trip if the bar is provisional", async () => {
  const { request, execution } = telegramContext();
  const lookup = await evaluateDynamic(candles, request);
  if (!isExecutableTool(lookup) || !(lookup.endsTurn instanceof Function))
    throw new Error("Missing candle tool");
  const args = {
    query: "NVDA",
    interval: "1d",
    period: range,
    reply_format: "number",
  };
  fetchMarket.mockResolvedValueOnce(bar(day + "T00:00:00-04:00"));
  const closed = await lookup.execute(args, execution);
  expect(lookup.endsTurn(closed)).toBe(true);
  expect(marketPriceAnswer.parse(closed).webChatPriceReply).toBe("121.25");
  fetchMarket.mockResolvedValueOnce(bar(now));
  const today = "2025-08-18";
  const open = await lookup.execute(
    { ...args, period: { ...range, from: today, through: today } },
    execution
  );
  expect(lookup.endsTurn(open)).toBe(false);
});
