import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  initializeTelegramFollowUps,
  readWebChatPilot,
  setWebChatPilot,
} from "@db/services/webchat-pilot";
import type * as Environment from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";

const pilot = vi.hoisted(() => ({
  flag: "1",
  userId: "better-auth:participant",
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const actual = await importOriginal<typeof Environment>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get MOTIVE_PROACTIVE_REVIEW() {
        return pilot.flag;
      },
      get MOTIVE_WEBCHAT_PILOT_USER_ID() {
        return pilot.userId;
      },
    },
  };
});

const client = new PGlite();
const database = drizzle(client, { schema });
const participant = accessScopeForUser("better-auth:participant");
const other = accessScopeForUser("better-auth:someone-else");
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: PGlite runs the actual production schema and supported Drizzle calls in an isolated PostgreSQL engine.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the database transport is substituted.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  pilot.flag = "1";
  pilot.userId = participant.userId;
  await database.delete(schema.workspaces);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("requires the enabled deployment and exact participant, even for direct writes", async () => {
  const unavailable = { available: false, enabled: false };
  expect(await setWebChatPilot("pilot", other, true)).toEqual(unavailable);
  pilot.flag = "0";
  expect(await setWebChatPilot("pilot", participant, true)).toEqual(
    unavailable
  );
  pilot.flag = "1";
  pilot.userId = "";
  expect(await readWebChatPilot("pilot", participant)).toEqual(unavailable);
  expect(
    await database.select().from(schema.webChatPilotEnrollments)
  ).toHaveLength(0);
  expect(await database.select().from(schema.workspaces)).toHaveLength(0);
});

it("starts off, preserves consent time across retries, and gives a rejoin a new start time", async () => {
  const off = { available: true, enabled: false };
  const on = { available: true, enabled: true };
  expect(await readWebChatPilot("pilot", participant)).toEqual(off);
  expect(await setWebChatPilot("pilot", participant, true)).toEqual(on);
  expect(await readWebChatPilot("pilot", participant)).toEqual(on);
  expect(await readWebChatPilot("other-deployment", participant)).toEqual(off);
  expect(
    await readWebChatPilot("pilot", { ...participant, workspaceId: "another" })
  ).toEqual(off);
  expect(await readWebChatPilot("pilot", other)).toEqual({
    available: false,
    enabled: false,
  });
  const oldTime = new Date("2020-01-01T00:00:00Z");
  await database
    .update(schema.webChatPilotEnrollments)
    .set({ enrolledAt: oldTime });
  await setWebChatPilot("pilot", participant, true);
  const [retried] = await database
    .select()
    .from(schema.webChatPilotEnrollments);
  expect(retried?.enrolledAt).toEqual(oldTime);
  await setWebChatPilot("pilot", participant, false);
  expect(await readWebChatPilot("pilot", participant)).toEqual(off);
  await setWebChatPilot("pilot", participant, true);
  const [rejoined] = await database
    .select()
    .from(schema.webChatPilotEnrollments);
  expect(rejoined?.enrolledAt.getTime()).toBeGreaterThan(oldTime.getTime());
});

it("defaults admitted Telegram users to on prospectively, and lets a withdrawal survive re-entry and races", async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123,234");
  const tg = accessScopeForUser("telegram:123");
  const firstOff = accessScopeForUser("telegram:234");
  const on = { available: true, enabled: true },
    off = { available: true, enabled: false },
    denied = { available: false, enabled: false };
  try {
    expect(await initializeTelegramFollowUps("prod", participant)).toEqual(
      denied
    );
    expect(
      await initializeTelegramFollowUps("prod", {
        ...tg,
        workspaceId: other.workspaceId,
      })
    ).toEqual(denied);
    expect(
      await initializeTelegramFollowUps(
        "prod",
        accessScopeForUser("telegram:999")
      )
    ).toEqual(denied);
    expect(
      await setWebChatPilot("prod", accessScopeForUser("telegram:999"), false)
    ).toEqual(denied);
    expect(await database.select().from(schema.workspaces)).toHaveLength(0);
    pilot.flag = "0";
    expect(await initializeTelegramFollowUps("prod", tg)).toEqual(denied);
    pilot.flag = "1";
    expect(
      await Promise.all([
        initializeTelegramFollowUps("prod", tg),
        initializeTelegramFollowUps("prod", tg),
      ])
    ).toEqual([on, on]);
    const [original] = await database
      .select()
      .from(schema.webChatPilotEnrollments);
    expect(original?.enrolledAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await initializeTelegramFollowUps("prod", tg);
    expect(
      await database.select().from(schema.webChatPilotEnrollments)
    ).toEqual([original]);
    await Promise.all([
      initializeTelegramFollowUps("prod", firstOff),
      setWebChatPilot("prod", firstOff, false),
    ]);
    expect(await initializeTelegramFollowUps("prod", firstOff)).toEqual(off);
    await setWebChatPilot("prod", firstOff, false);
    expect(
      await database.select().from(schema.telegramFollowupOptOuts)
    ).toHaveLength(1);
    expect(await setWebChatPilot("prod", firstOff, true)).toEqual(on);
    expect(
      await database.select().from(schema.telegramFollowupOptOuts)
    ).toHaveLength(0);
    await setWebChatPilot("prod", tg, false);
    expect(await initializeTelegramFollowUps("other-deployment", tg)).toEqual(
      on
    );
    expect(await initializeTelegramFollowUps("prod", tg)).toEqual(off);
    expect(await readWebChatPilot("prod", participant)).toEqual(off);
  } finally {
    vi.unstubAllEnvs();
  }
});
