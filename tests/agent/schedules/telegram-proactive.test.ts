import { telegramAlertCommand } from "@agent/lib/telegram-proactive";
import { deliverPendingTelegramFinding } from "@agent/lib/telegram-findings";
import {
  readTelegramMessageAnchor,
  saveTelegramMessageAnchor,
} from "@db/services/telegram-message-anchors";
import { setWebChatPilot } from "@db/services/webchat-pilot";
vi.mock("@agent/lib/personal-note-namespace", () => ({
  runtimePersonalNoteNamespace: () => "deployment-a",
}));
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  claimChartCloseWatch,
  finishChartCloseWatch,
  prepareChartCloseWatch,
  queueChartCloseWatch,
} from "@db/services/chart-close-watches";
import { listChatFindings } from "@db/services/chat-findings";
import { claimChartWatchCandidate } from "@db/services/chart-watch-candidates";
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
const namespace = "deployment-a";
const turnId = "comparison";
const userExcerpt = "오늘 3일선 위에서 마감하는지 궁금해.";
const answerExcerpt = "지금은 잠정적으로 3일선 위에 있어요.";
const at = (day: string) => new Date(day + "T00:00:00Z");
const deliveredAt = new Date("2026-12-01T03:00:00Z");
const dueAt = at("2026-12-02");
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
it("keeps Telegram off until consent, delivers the confirmed chart to the original private topic and anchors its reply", async () => {
  const tg = accessScopeForUser("telegram:456");
  const other = accessScopeForUser("telegram:789");
  const thread = "tg-source";
  const tgScope = "tg-notes";
  await ensureScope(tg);
  await claimSession(tg, thread);
  await database.insert(schema.chats).values({
    workspaceId: tg.workspaceId,
    sessionId: thread,
    title: "Telegram",
    channel: "channel:telegram",
  });
  const id = await saveWorkspacePriceChart(tg, original);
  const candidate = {
    namespace,
    scope: tg,
    scopeKey: tgScope,
    sessionId: thread,
    turnId,
    chartId: id,
    period,
    userExcerpt,
    answerExcerpt,
    dueAt,
  };
  await registerPersonalReviewScope(
    namespace,
    tg,
    tgScope,
    thread,
    at("2026-11-30")
  );
  const receipt = {
    turnId,
    originMessageIds: ["message:origin"],
    relatedNoteIds: [],
    question: userExcerpt,
    answers: [answerExcerpt],
    chartId: id,
    deliveredAt,
  };
  await recordWebChatDeliveredTurns(namespace, tg, tgScope, thread, [receipt]);
  expect(await queueChartCloseWatch(candidate)).toBe(false);
  await database
    .insert(schema.webChatPilotEnrollments)
    .values({ ...tg, namespace, enrolledAt: at("2026-11-30") });
  await recordWebChatDeliveredTurns(namespace, tg, tgScope, thread, [receipt]);
  await saveTelegramMessageAnchor(tg, {
    sessionId: thread,
    topicId: 13,
    messageId: "24",
    conversationStart: 2,
  });
  const discovered = await claimChartWatchCandidate(namespace, deliveredAt);
  expect(discovered?.scope).toEqual(tg);
  if (!discovered) throw new Error("Missing chart candidate.");
  expect(
    await queueChartCloseWatch(
      { ...candidate, candidateToken: discovered.candidateToken },
      deliveredAt
    )
  ).toBe(true);
  const job = await claimChartCloseWatch(namespace, dueAt);
  if (!job) throw new Error("Missing Telegram comparison.");
  const input = await prepareChartCloseWatch(job, dueAt);
  if (!input) throw new Error("Missing Telegram context.");
  await finishChartCloseWatch(
    job,
    input.fingerprint,
    approved,
    { chart, observation },
    dueAt
  );
  expect(await listChatFindings(namespace, other, thread)).toEqual([]);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ ok: true, result: { message_id: 91 } }));
  vi.stubGlobal("fetch", request);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "fixture");
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "456");
  vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://fixture.example");
  try {
    await deliverPendingTelegramFinding();
    await deliverPendingTelegramFinding();
    expect(request).toHaveBeenCalledTimes(1);
    const [publication] = await database
      .select()
      .from(schema.webChatChartPublications);
    if (!publication) throw new Error("Missing published chart.");
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe("https://api.telegram.org/botfixture/sendPhoto");
    const form = init?.body;
    if (!(form instanceof FormData))
      throw new Error("Expected a multipart chart preview.");
    expect(form.get("chat_id")).toBe("456");
    expect(form.get("message_thread_id")).toBe("13");
    const photo = form.get("photo");
    if (!(photo instanceof Blob)) throw new Error("Missing chart PNG.");
    expect(photo.type).toBe("image/png");
    expect(
      Buffer.from(await photo.arrayBuffer())
        .subarray(1, 4)
        .toString()
    ).toBe("PNG");
    expect(
      JSON.parse(z.string().parse(form.get("reply_markup")))
    ).toMatchObject({
      inline_keyboard: [
        [
          {
            web_app: {
              url:
                "https://fixture.example/telegram/chart/" + publication.chartId,
            },
          },
        ],
      ],
    });
    expect(await readTelegramMessageAnchor(tg, 13, 2, "91")).toMatchObject({
      sessionId: thread,
      findingId: "chart:" + job.id,
    });
    expect(await readTelegramMessageAnchor(other, 13, 2, "91")).toBeUndefined();
    await setWebChatPilot(namespace, tg, false);
    expect(
      await database.select().from(schema.telegramFindingDeliveries)
    ).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}, 30_000);

it("requires an invited account to opt in and preserves a separate web enrollment", async () => {
  const web = accessScopeForUser("better-auth:alice");
  await setWebChatPilot(namespace, web, true);
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "457");
  try {
    expect(await telegramAlertCommand("/alerts_on", "701")).toBeNull();
    expect(
      await telegramAlertCommand("/alerts_on@anotherbot", "457")
    ).toBeNull();
    expect(await telegramAlertCommand("/alerts", "457")).toContain("켜져");
    expect(
      await telegramAlertCommand("/alerts_on@motivetesttestbot", "457")
    ).toContain("켜져");
    pilot.enabled = "0";
    expect(await telegramAlertCommand("/alerts_off", "457")).toContain("꺼져");
    pilot.enabled = "1";
    expect(await telegramAlertCommand("/alerts", "457")).toContain("꺼져");
    expect(
      await database
        .select({ user: schema.webChatPilotEnrollments.userId })
        .from(schema.webChatPilotEnrollments)
    ).toEqual([{ user: web.userId }]);
  } finally {
    vi.unstubAllEnvs();
  }
});
