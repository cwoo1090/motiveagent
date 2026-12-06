import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  claimChartCloseWatch,
  finishChartCloseWatch,
  prepareChartCloseWatch,
  queueChartCloseWatch,
  retryChartCloseWatch,
} from "@db/services/chart-close-watches";
import {
  listChatFindings,
  getPublishedChatFinding,
  hasPublishedChartFinding,
} from "@db/services/chat-findings";
import {
  claimChartWatchCandidate,
  settleChartWatchCandidate,
} from "@db/services/chart-watch-candidates";
import { registerPersonalReviewScope } from "@db/services/personal-reviews";
import { saveWorkspacePriceChart } from "@db/services/price-charts";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import { recordWebChatDeliveredTurns } from "@db/services/webchat-delivered";
import type * as Environment from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  buildChartSnapshot,
  candleSource,
} from "@shared/telegram-chart/contract";

const pilot = vi.hoisted(() => ({ enabled: "1", userId: "better-auth:alice" }));
vi.mock("@shared/environment", async (importOriginal) => {
  const original = await importOriginal<typeof Environment>();
  return {
    ...original,
    env: {
      ...original.env,
      get MOTIVE_PROACTIVE_REVIEW() {
        return pilot.enabled;
      },
      get MOTIVE_WEBCHAT_PILOT_USER_ID() {
        return pilot.userId;
      },
    },
  };
});

const client = new PGlite();
const database = drizzle(client, { schema });
const scope = accessScopeForUser(pilot.userId);
const namespace = "deployment-a";
const scopeKey = "memory-a";
const sessionId = "chat-a";
const turnId = "comparison";
const userExcerpt = "오늘 3일선 위에서 마감하는지 궁금해.";
const answerExcerpt = "지금은 잠정적으로 3일선 위에 있어요.";
const at = (day: string) => new Date(day + "T00:00:00Z");
const deliveredAt = new Date("2026-12-01T03:00:00Z");
const dueAt = at("2026-12-02");
const later = (minutes: number) => new Date(dueAt.getTime() + minutes * 60_000);
const symbol = "005930";
const period = 3;

const original = buildChartSnapshot({
  symbol,
  name: "삼성전자",
  unit: "KRW",
  interval: "1d",
  timeZone: "Asia/Seoul",
  period: { kind: "latest", count: 3 },
  from: null,
  through: null,
  complete: true,
  visibleFrom: at("2026-11-27").toISOString(),
  observedAt: new Date(deliveredAt.getTime() - 5 * 60_000).toISOString(),
  movingAverages: [period],
  source: candleSource,
  candles: ["2026-11-27", "2026-11-30", "2026-12-01"].map((day, i) => ({
    at: at(day).toISOString(),
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
    volume: 240,
  })),
});
const chart = buildChartSnapshot({
  ...original,
  studies: [
    {
      type: "sma",
      label: "3일선",
      parameters: { period },
      pane: "price",
      series: [
        { key: "sma", label: "3일선", kind: "line", points: [[2, 102]] },
      ],
    },
  ],
  observedAt: dueAt.toISOString(),
});
const observation = {
  symbol,
  name: chart.name,
  unit: chart.unit,
  sessionDate: "2026-12-01",
  observedAt: dueAt.toISOString(),
  close: 103,
  sma: 102,
  period,
  relation: "above" as const,
};
const approved = {
  action: "send_now",
  reason: "The issued question now has a confirmed answer.",
  text: "어제 보시던 3일선 위에서 마감했어요.",
} as const;
let chartId: string;
function queue(
  overrides: Partial<Parameters<typeof queueChartCloseWatch>[0]> = {},
  now = deliveredAt
) {
  return queueChartCloseWatch(
    {
      namespace,
      scope,
      scopeKey,
      sessionId,
      turnId,
      chartId,
      period,
      userExcerpt,
      answerExcerpt,
      dueAt,
      ...overrides,
    },
    now
  );
}

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: production services execute their regular PostgreSQL queries on an in-memory database.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the database transport changes.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});
beforeEach(async () => {
  pilot.enabled = "1";
  pilot.userId = scope.userId;
  await database.delete(schema.workspaces);
  await ensureScope(scope);
  await claimSession(scope, sessionId);
  await database.insert(schema.chats).values({
    workspaceId: scope.workspaceId,
    sessionId,
    channel: "channel:eve",
    title: "Investing",
  });
  await registerPersonalReviewScope(
    namespace,
    scope,
    scopeKey,
    sessionId,
    at("2026-11-30")
  );
  chartId = await saveWorkspacePriceChart(scope, original);
});
async function addReceipt(
  id: string,
  question: string,
  answer: string,
  time: Date,
  deliveredChartId?: string
) {
  await recordWebChatDeliveredTurns(namespace, scope, scopeKey, sessionId, [
    {
      turnId: id,
      chartId: deliveredChartId ?? null,
      originMessageIds: [`message:${id}`],
      relatedNoteIds: [],
      question,
      answers: [answer],
      deliveredAt: time,
    },
  ]);
}
async function enroll(time = at("2026-11-30")) {
  await database
    .insert(schema.webChatPilotEnrollments)
    .values({ ...scope, namespace, enrolledAt: time });
}
async function seedEligible() {
  await enroll();
  await addReceipt(turnId, userExcerpt, answerExcerpt, deliveredAt, chartId);
}
async function claim(time = dueAt) {
  const job = await claimChartCloseWatch(namespace, time);
  if (!job) throw new Error("Expected a due close check");
  return job;
}
async function prepare(job: Awaited<ReturnType<typeof claim>>, time = dueAt) {
  const input = await prepareChartCloseWatch(job, time);
  if (!input)
    throw new Error("Expected the retained, owned origin and conversation");
  return input;
}

it("lets a genuine callback activate its backfilled receipt exactly once", async () => {
  await enroll();
  const row = {
    turnId,
    chartId,
    originMessageIds: [`message:${turnId}`],
    relatedNoteIds: [],
    question: userExcerpt,
    answers: [answerExcerpt],
    deliveredAt,
  };
  await recordWebChatDeliveredTurns(
    namespace,
    scope,
    scopeKey,
    sessionId,
    [row],
    false
  );
  expect(await claimChartWatchCandidate(namespace, dueAt)).toBeNull();
  await recordWebChatDeliveredTurns(namespace, scope, scopeKey, sessionId, [
    row,
  ]);
  const job = await claimChartWatchCandidate(namespace, dueAt);
  if (!job) throw new Error("Expected live classification");
  await settleChartWatchCandidate(job, false, dueAt);
  await recordWebChatDeliveredTurns(namespace, scope, scopeKey, sessionId, [
    row,
  ]);
  expect(await claimChartWatchCandidate(namespace, dueAt)).toBeNull();
});

it("screens chart receipts only after opt-in and fences expired candidate tokens on retry and acceptance", async () => {
  await addReceipt(
    "before-opt-in",
    userExcerpt,
    answerExcerpt,
    at("2026-11-29"),
    chartId
  );
  expect(await claimChartWatchCandidate(namespace, deliveredAt)).toBeNull();
  await seedEligible();
  const [a, b] = await Promise.all([
    claimChartWatchCandidate(namespace, deliveredAt),
    claimChartWatchCandidate(namespace, deliveredAt),
  ]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const first = a ?? b;
  if (!first) throw new Error("Expected an eligible chart receipt");
  expect(first).toMatchObject({
    namespace,
    scope,
    scopeKey,
    sessionId,
    turnId,
    chartId,
    chart: original,
    question: userExcerpt,
    answers: [answerExcerpt],
  });
  await settleChartWatchCandidate(first, true, deliveredAt);
  expect(await claimChartWatchCandidate(namespace, deliveredAt)).toBeNull();
  const retry = await claimChartWatchCandidate(namespace, dueAt);
  if (!retry) throw new Error("Expected an eligible retry after backoff");
  expect(retry.candidateToken).not.toEqual(first.candidateToken);
  await settleChartWatchCandidate(first, false, dueAt);
  expect(await queue({ candidateToken: first.candidateToken }, dueAt)).toBe(
    false
  );
  expect(await queue({ candidateToken: retry.candidateToken }, dueAt)).toBe(
    true
  );
  await settleChartWatchCandidate(retry, false, dueAt);
  expect(await claimChartWatchCandidate(namespace, later(6))).toBeNull();
});

it("admits one owned comparison only when its user and answer quotes survive and opt-in predates the exchange", async () => {
  expect(await queue()).toBe(false);
  await seedEligible();
  pilot.enabled = "0";
  expect(await queue()).toBe(false);
  pilot.enabled = "1";
  const unshown = await saveWorkspacePriceChart(scope, original);
  expect(await queue({ chartId: unshown })).toBe(false);
  const other = accessScopeForUser("better-auth:bob");
  await ensureScope(other);
  const borrowedChart = await saveWorkspacePriceChart(other, original);
  expect(await queue({ chartId: borrowedChart })).toBe(false);
  expect(await queue({ userExcerpt: "Never said this" })).toBe(false);
  expect(await queue({ answerExcerpt: "Not a delivered answer" })).toBe(false);
  const admissions = await Promise.all([queue(), queue()]);
  expect(admissions.filter(Boolean)).toHaveLength(1);
  expect(await claimChartCloseWatch("other-deployment", dueAt)).toBeNull();
  expect(await claimChartCloseWatch(namespace, later(-1))).toBeNull();
  expect(await database.select().from(schema.chartCloseWatches)).toHaveLength(
    1
  );
});

it("publishes the approved snapshot once to its originating chat and preserves the original chart", async () => {
  await seedEligible();
  await queue();
  const [a, b] = await Promise.all([
    claimChartCloseWatch(namespace, dueAt),
    claimChartCloseWatch(namespace, dueAt),
  ]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const job = a ?? b;
  if (!job) throw new Error("Missing leased comparison");
  const input = await prepare(job);
  expect(input.original).toEqual(original);
  const publish = (result = { observation, chart }) =>
    finishChartCloseWatch(job, input.fingerprint, approved, result, later(1));
  await expect(
    publish({ chart, observation: { ...observation, sma: 100 } })
  ).rejects.toThrow("verified close and moving average");
  await expect(
    publish({ observation, chart: { ...chart, symbol: "NVDA" } })
  ).rejects.toThrow("verified close and moving average");
  expect(
    await database.select().from(schema.webChatChartPublications)
  ).toHaveLength(0);
  expect(await publish()).toBe(true);
  expect(await publish()).toBe(false);
  expect(await claimChartCloseWatch(namespace, later(120))).toBeNull();
  // The same closing observation can answer more than one retained turn.
  // Its second evaluation must not create another chart or message.
  const secondTurn = "rephrased";
  await addReceipt(
    secondTurn,
    userExcerpt,
    answerExcerpt,
    new Date(deliveredAt.getTime() + 60000),
    chartId
  );
  expect(await queue({ turnId: secondTurn }, later(2))).toBe(true);
  const second = await claim(later(2));
  const secondInput = await prepare(second, later(2));
  await finishChartCloseWatch(
    second,
    secondInput.fingerprint,
    approved,
    { observation, chart },
    later(3)
  );
  const messages = await database
    .select()
    .from(schema.webChatChartPublications);
  expect(messages).toHaveLength(1);
  const published = messages[0];
  if (!published) throw new Error("Expected a committed chart finding");
  const id = `chart:${published.id}`;
  expect(await listChatFindings(namespace, scope, sessionId)).toMatchObject([
    { id, chartId: published.chartId, text: approved.text },
  ]);
  expect(
    await getPublishedChatFinding(namespace, scope, sessionId, id)
  ).toMatchObject({ kind: "chart", chartId: published.chartId, observation });
  expect(
    await hasPublishedChartFinding(
      namespace,
      scope,
      sessionId,
      published.chartId
    )
  ).toBe(true);
  expect(
    await hasPublishedChartFinding(namespace, scope, sessionId, chartId)
  ).toBe(false);
  expect(
    await hasPublishedChartFinding(
      namespace,
      scope,
      "another-chat",
      published.chartId
    )
  ).toBe(false);
  expect(
    await getPublishedChatFinding("other-deployment", scope, sessionId, id)
  ).toBeNull();
  expect(
    await listChatFindings(
      namespace,
      accessScopeForUser("better-auth:bob"),
      sessionId
    )
  ).toHaveLength(0);
  expect(published).toMatchObject({
    sessionId,
    originMessageId: turnId + ":user",
    text: approved.text,
  });
  const saved = await database.select().from(schema.priceCharts);
  expect(saved).toHaveLength(2);
  expect(saved.find((row) => row.id === chartId)?.snapshot).toEqual(original);
  expect(saved.find((row) => row.id === published.chartId)?.snapshot).toEqual(
    chart
  );
});

it("binds an uncharted follow-up to its immediately preceding chart and stops if that actual chart receipt is forgotten", async () => {
  await enroll();
  const chartTurn = "show-chart";
  const first = new Date(deliveredAt.getTime() - 60_000);
  await addReceipt(
    chartTurn,
    "일봉이랑 3일선을 보여줘.",
    "삼성전자 일봉이에요.",
    first,
    chartId
  );
  await addReceipt(turnId, userExcerpt, answerExcerpt, deliveredAt);
  const [followUp] = await database
    .select()
    .from(schema.webChatDeliveredTurns)
    .where(eq(schema.webChatDeliveredTurns.turnId, turnId));
  expect(followUp).toMatchObject({ chartId, chartSourceTurnId: chartTurn });
  expect(await queue()).toBe(true);
  await addReceipt(
    "unrelated",
    "오늘 다른 종목도 궁금해.",
    "어느 종목을 볼까요?",
    new Date(deliveredAt.getTime() + 60_000)
  );
  const [next] = await database
    .select()
    .from(schema.webChatDeliveredTurns)
    .where(eq(schema.webChatDeliveredTurns.turnId, "unrelated"));
  expect(next).toMatchObject({ chartId: null, chartSourceTurnId: null });
  const job = await claim();
  const input = await prepare(job);
  expect(input.turn).toMatchObject({
    turnId,
    question: userExcerpt,
    answers: [answerExcerpt],
  });
  await database
    .delete(schema.webChatDeliveredTurns)
    .where(eq(schema.webChatDeliveredTurns.turnId, chartTurn));
  expect(
    await finishChartCloseWatch(
      job,
      input.fingerprint,
      approved,
      { observation, chart },
      later(1)
    )
  ).toBe(false);
  expect(
    await database.select().from(schema.webChatChartPublications)
  ).toHaveLength(0);
});

it("reclaims an expired lease and retries missing prices without creating messages; a private decision remains private", async () => {
  await seedEligible();
  await queue();
  const stale = await claim();
  const originalInput = await prepare(stale);
  const replacement = await claim(later(31));
  expect(replacement.leaseToken).not.toBe(stale.leaseToken);
  await retryChartCloseWatch(stale, later(100), later(32));
  expect(
    await finishChartCloseWatch(
      stale,
      originalInput.fingerprint,
      approved,
      { observation, chart },
      later(32)
    )
  ).toBe(false);
  await retryChartCloseWatch(replacement, later(65), later(32));
  expect(await claimChartCloseWatch(namespace, later(64))).toBeNull();
  const renewed = await claim(later(65));
  const refreshed = await prepare(renewed, later(65));
  expect(
    await finishChartCloseWatch(
      renewed,
      refreshed.fingerprint,
      {
        action: "use_on_return",
        reason: "The user moved on to another decision.",
      },
      undefined,
      later(66)
    )
  ).toBe(true);
  expect(
    await database.select().from(schema.webChatChartPublications)
  ).toHaveLength(0);
  expect(await database.select().from(schema.priceCharts)).toHaveLength(1);
  expect(await claimChartCloseWatch(namespace, later(120))).toBeNull();
});

it("rechecks intervening conversation under the same transaction before publishing", async () => {
  await seedEligible();
  await queue();
  const job = await claim();
  const input = await prepare(job);
  await addReceipt(
    "changed",
    "이 건은 그만 봐줘.",
    "여기서 마칠게요.",
    later(1)
  );
  expect(
    await finishChartCloseWatch(
      job,
      input.fingerprint,
      approved,
      { observation, chart },
      later(2)
    )
  ).toBe(false);
  expect(
    await database.select().from(schema.webChatChartPublications)
  ).toHaveLength(0);
  expect(await database.select().from(schema.priceCharts)).toHaveLength(1);
});

it("does not treat opting back in as permission for an earlier chart conversation", async () => {
  await seedEligible();
  await queue();
  const job = await claim();
  const input = await prepare(job);
  await database.delete(schema.webChatPilotEnrollments);
  await enroll(later(1));
  expect(
    await finishChartCloseWatch(
      job,
      input.fingerprint,
      approved,
      { observation, chart },
      later(2)
    )
  ).toBe(false);
  expect(
    await database.select().from(schema.webChatChartPublications)
  ).toHaveLength(0);
  expect(await queue({}, later(2))).toBe(false);
});
