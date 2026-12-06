import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { ensureScope } from "@db/services/scope";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { accessScopeForUser } from "@shared/identity/access-scope";

const client = new PGlite();
const database = drizzle(client, { schema });
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The isolated PostgreSQL-compatible driver runs the full Drizzle schema.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The PGlite driver runs the same application schema in an isolated database.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("routes messages around historical resets by owner and topic", async () => {
  const alice = accessScopeForUser("telegram:1001");
  const bob = accessScopeForUser("telegram:2002");
  await Promise.all([ensureScope(alice), ensureScope(bob)]);
  await database.insert(schema.telegramConversationResets).values([
    { ...alice, topicId: 0, messageId: 30 },
    { ...alice, topicId: 0, messageId: 20 },
    { ...bob, topicId: 0, messageId: 22 },
    { ...alice, topicId: 4, messageId: 25 },
  ]);
  expect(await telegramConversationForMessage(alice, 0, 15)).toBeUndefined();
  expect(await telegramConversationForMessage(alice, 0, 30)).toBe(20);
  expect(await telegramConversationForMessage(alice, 0, 31)).toBe(30);
  expect(await telegramConversationForMessage(alice, 0)).toBe(30);
  expect(await telegramConversationForMessage(alice, 4, 31)).toBe(25);
  expect(await telegramConversationForMessage(bob, 0, 31)).toBe(22);
  expect(await telegramConversationForMessage(bob, 4, 31)).toBeUndefined();
});

it("limits message receipts to the same private owner, topic, session and /new boundary", async () => {
  const { claimSession } = await import("@db/services/sessions");
  const {
    saveTelegramMessageAnchor,
    readTelegramMessageAnchor,
    readTelegramSessionDestination,
    hasTelegramSessionChart,
  } = await import("@db/services/telegram-message-anchors");
  const alice = accessScopeForUser("telegram:1001"),
    bob = accessScopeForUser("telegram:2002");
  await ensureScope(alice);
  await claimSession(alice, "tg-anchor-session");
  const chartId = "d0d94229-7fbb-476c-a1cf-3047dab7704b";
  const anchor = {
    sessionId: "tg-anchor-session",
    topicId: 3,
    conversationStart: 4,
    messageId: "42",
    chartId,
  };
  await saveTelegramMessageAnchor(alice, anchor);
  await saveTelegramMessageAnchor(alice, { ...anchor, chartId: null });
  expect(await readTelegramMessageAnchor(alice, 3, 4, "42")).toMatchObject({
    sessionId: "tg-anchor-session",
    chartId,
  });
  expect(await readTelegramMessageAnchor(alice, 3, 5, "42")).toBeUndefined();
  expect(await readTelegramMessageAnchor(alice, 0, 4, "42")).toBeUndefined();
  expect(await readTelegramMessageAnchor(bob, 3, 4, "42")).toBeUndefined();
  expect(
    await hasTelegramSessionChart(alice, "tg-anchor-session", chartId)
  ).toBe(true);
  expect(await hasTelegramSessionChart(alice, "elsewhere", chartId)).toBe(
    false
  );
  expect(
    await readTelegramSessionDestination(alice, "tg-anchor-session")
  ).toEqual({ chatId: "1001", topicId: 3, conversationStart: 4 });
  expect(
    await readTelegramSessionDestination(bob, "tg-anchor-session")
  ).toBeUndefined();
  expect(
    await readTelegramSessionDestination(
      accessScopeForUser("better-auth:1001"),
      "tg-anchor-session"
    )
  ).toBeUndefined();
});
