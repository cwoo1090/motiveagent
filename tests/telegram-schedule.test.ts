import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import * as Database from "@db";
import * as schema from "@db/schema";
import { ensureScope } from "@db/services/scope";
import {
  createScheduledAgentJob,
  updateScheduledAgentJob,
} from "@db/services/scheduled-agent-jobs";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { GET, PATCH } from "@app/telegram/schedule/items/route";

const client = new PGlite();
const token = "test-schedule-bot-token";
const alice = accessScopeForUser("telegram:123");
const room = {
  conversationChannel: "telegram",
  conversationId: "123",
} as const;
const startedAt = new Date("2026-09-01T12:00:00.000Z");
let mainId: string;
let topicId: string;
let expiredId: string;

beforeAll(async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123,234");
  vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", undefined);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", token);
  const database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the driver changes when running the same Drizzle queries.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await ensureScope(alice);
  const schedule = {
    ...room,
    missedRunPolicy: "run_latest",
    prompt: "Review the market calendar.",
    timing: {
      kind: "interval",
      anchoredAt: startedAt.toISOString(),
      everyMinutes: 60,
    },
  } as const;
  mainId = (await createScheduledAgentJob(alice, schedule, startedAt)).id;
  topicId = (
    await createScheduledAgentJob(
      alice,
      { ...schedule, telegramTopicId: 15 },
      startedAt
    )
  ).id;
  expiredId = (
    await createScheduledAgentJob(
      alice,
      {
        ...schedule,
        timing: { kind: "once", at: "2026-09-01T13:00:00.000Z" },
      },
      startedAt
    )
  ).id;
  await updateScheduledAgentJob(alice, room, expiredId, { status: "paused" });
}, 20_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await client.close();
});

function launch(id: number, authDate = Math.floor(Date.now() / 1000)) {
  const data = new URLSearchParams({
    auth_date: String(authDate),
    user: JSON.stringify({ id }),
  });
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  const text = Array.from(data, ([name, value]) => `${name}=${value}`).join(
    "\n"
  );
  data.set("hash", createHmac("sha256", key).update(text).digest("hex"));
  return data.toString();
}

function request(auth: string, topic?: string, body?: string) {
  const url = new URL("https://example.test/telegram/schedule/items");
  if (topic) url.searchParams.set("topic", topic);
  return new Request(url, {
    headers: { "x-telegram-init-data": auth },
    method: body === undefined ? "GET" : "PATCH",
    body,
  });
}

it("requires fresh signed access for an invited user and lists only the requested topic", async () => {
  const invalid = [
    "",
    launch(123, 0),
    launch(345),
    launch(123).replace("123", "234"),
  ];
  await Promise.all(
    invalid.map(async (auth) => {
      const [read, write] = await Promise.all([
        GET(request(auth)),
        PATCH(request(auth, undefined, JSON.stringify({ id: mainId }))),
      ]);
      expect(read.status).toBe(403);
      expect(read.headers.get("cache-control")).toContain("no-store");
      expect(write.status).toBe(403);
    })
  );
  expect((await GET(request(launch(123), "-1"))).status).toBe(400);
  await expect((await GET(request(launch(234)))).json()).resolves.toEqual([]);
  const main = await GET(request(launch(123)));
  expect(main.status).toBe(200);
  await expect(main.json()).resolves.toMatchObject([
    { id: mainId, status: "active", nextAt: "2026-09-01T13:00:00.000Z" },
    { id: expiredId, status: "paused", canResume: false },
  ]);
  const topic = await GET(request(launch(123), "15"));
  await expect(topic.json()).resolves.toMatchObject([{ id: topicId }]);
});

it("pauses and resumes only the owner's current reservation, with no stale or expired changes", async () => {
  const pause = JSON.stringify({ id: topicId, status: "active", revision: 0 });
  expect((await PATCH(request(launch(234), "15", pause))).status).toBe(409);
  expect((await PATCH(request(launch(123), undefined, pause))).status).toBe(
    409
  );
  expect((await PATCH(request(launch(123), "15", pause))).status).toBe(204);
  expect((await PATCH(request(launch(123), "15", pause))).status).toBe(409);
  const paused = await GET(request(launch(123), "15"));
  await expect(paused.json()).resolves.toMatchObject([
    { status: "paused", nextAt: null, canResume: true, revision: 1 },
  ]);
  const resume = JSON.stringify({ id: topicId, status: "paused", revision: 1 });
  expect((await PATCH(request(launch(123), "15", resume))).status).toBe(204);
  const active = await GET(request(launch(123), "15"));
  const rows = z
    .array(
      z.object({
        status: z.literal("active"),
        nextAt: z.iso.datetime(),
        revision: z.literal(2),
      })
    )
    .parse(await active.json());
  expect(rows).toHaveLength(1);
  expect(
    (
      await PATCH(
        request(
          launch(123),
          undefined,
          JSON.stringify({
            id: expiredId,
            status: "paused",
            revision: 1,
          })
        )
      )
    ).status
  ).toBe(409);
});
