import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { finishMarketWatch } from "@db/services/market-watches";
import { checkWatchFilings, checkWatchNews, checkWatchPrice } from "./evaluate";

const { generate, model } = vi.hoisted(() => ({
  generate: vi.fn<() => Promise<{ output: unknown }>>(),
  model: vi.fn<() => Promise<null>>(),
}));
vi.mock("ai", () => ({
  generateText: generate,
  Output: { object: vi.fn<() => void>() },
}));
vi.mock("@agent/lib/distill-personal-memory", () => ({ memoryModel: model }));

type Watch = Parameters<typeof finishMarketWatch>[0];
const start = new Date("2026-12-03T01:00:00Z");
const now = new Date("2026-12-03T01:10:00Z");
const base = {
  id: "watch",
  workspaceId: "workspace",
  userId: "user",
  namespace: "test",
  sessionId: "session",
  requestKey: "key",
  channel: "web",
  topicId: 0,
  anchorId: "",
  language: "ko",
  mode: "once",
  status: "active",
  validationAttempts: 0,
  validationError: null,
  armedAt: start,
  nextCheckAt: start,
  lease: null,
  leaseUntil: null,
  lastCheck: null,
  lastCheckAt: null,
  revision: 0,
  state: {},
  alertContext: null,
  timeZone: "Asia/Seoul",
} satisfies Omit<Watch, "rule">;
const article = {
  id: "news:a",
  title: "The transaction closed",
  at: "2026-12-03T01:09:30Z",
  source: "example.com",
  url: "https://example.com/a",
};

describe("condition monitoring", () => {
  it("alerts on a fresh observed crossing and preserves the baseline when prices are stale", () => {
    const watch: Watch = {
      ...base,
      rule: {
        kind: "price_cross",
        symbol: "005930",
        market: "KR",
        direction: "above",
        threshold: 100,
      },
    };
    const quote = {
      symbol: "005930",
      unit: "KRW",
      price: "105",
      asOf: "2026-12-03T01:10:00Z",
    };
    expect(checkWatchPrice(watch, quote, now).alert).toBeUndefined();
    const established = {
      ...watch,
      state: { price: { value: 95, at: "2026-12-03T01:04:00Z" } },
    };
    expect(
      checkWatchPrice(
        established,
        { ...quote, asOf: "2026-12-03T01:04:00Z" },
        now
      )
    ).toEqual({ status: "unavailable" });
    expect(checkWatchPrice(established, quote, now).alert?.text).toContain(
      "삼성전자 주가가 100원 위로 올라섰어요"
    );
    expect(
      checkWatchPrice(
        {
          ...established,
          state: { price: { value: 102, at: "2026-12-03T01:08:00Z" } },
        },
        quote,
        now
      ).alert
    ).toBeUndefined();
  });

  it("filters SEC forms by event time and handles amendments", () => {
    const watch: Watch = {
      ...base,
      rule: { kind: "sec_filing", symbol: "NVDA", forms: ["8-K"] },
    };
    const filing = { form: "8-K/A", evidence: article };
    expect(checkWatchFilings(watch, [filing], now).alert?.key).toBe(article.id);
    expect(
      checkWatchFilings(
        { ...watch, state: { seen: [article.id] } },
        [filing],
        now
      ).alert
    ).toBeUndefined();
    expect(
      checkWatchFilings(watch, [{ form: "10-K", evidence: article }], now).alert
    ).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  });

  it("skips the model with no new candidates and deduplicates an already reported fact", async () => {
    const watch: Watch = {
      ...base,
      mode: "each_change",
      rule: {
        kind: "news_change",
        subject: "A",
        query: "A acquisition",
        known: "In negotiations",
        changes: "Deal closes",
      },
    };
    await expect(
      checkWatchNews(
        { ...watch, state: { seen: [article.id] } },
        [article],
        now
      )
    ).resolves.toEqual({ status: "observed" });
    expect(model).not.toHaveBeenCalled();
    const notification = {
      action: "notify",
      candidateId: article.id,
      fact: "The transaction closed",
      headline: "Deal closed",
      detail: null,
    };
    generate.mockResolvedValueOnce({ output: notification });
    const first = await checkWatchNews(watch, [article], now);
    expect(first.alert?.text).toBe("Deal closed\n12월 3일 10:09 KST");
    expect(first.alert?.key).toBe(
      `news:${createHash("sha256").update(notification.fact).digest("hex")}`
    );
    const secondSource = {
      ...article,
      id: "ir:b",
      url: "https://example.com/b",
    };
    generate.mockResolvedValueOnce({
      output: { ...notification, candidateId: secondSource.id },
    });
    await expect(
      checkWatchNews(
        { ...watch, state: first.state ?? {} },
        [secondSource],
        now
      )
    ).resolves.toMatchObject({
      status: "observed",
      state: { seen: [article.id, secondSource.id] },
    });
  });
});
