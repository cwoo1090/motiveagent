import { runningTelegramTasks } from "@db/services/telegram-task-control";
import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { createChatTask } from "@db/services/chat-tasks";
import { claimSession } from "@db/services/sessions";
import { ensureScope } from "@db/services/scope";
import {
  claimTelegramTaskDelivery,
  confirmTelegramTaskDelivery,
  failTelegramTaskDelivery,
  getPendingTelegramTaskDispatch,
  isTelegramTaskWorkerActive,
  listPendingTelegramTaskDeliveries,
  recentConfirmedTelegramResearch,
  reviseTelegramTask,
  getTelegramTaskAcknowledgementState,
  telegramTaskDeliveryParts,
} from "@db/services/telegram-task-delivery";

const postgres = new PGlite();
const database = drizzle(postgres, { schema });
const alice = accessScopeForUser("telegram:123");
const bob = accessScopeForUser("telegram:234");
const session = "telegram-alice";
const route = {
  chatId: "123",
  topicId: 4,
  messageId: 51,
  conversationStart: null,
  acknowledgement: "I'll check.",
  dispatch: {
    prompt: "Compare the published results.",
    calculationOnly: false,
  },
};
const input = {
  chatSessionId: session,
  originText: "Compare these results.",
  title: "Results",
  revision: 2,
};
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: PGlite implements the same Drizzle operations against the full PostgreSQL schema.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Substitute only the database driver.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await ensureScope(alice);
  await ensureScope(bob);
  await claimSession(alice, session);
  await claimSession(bob, "bob-worker");
  await database.insert(schema.telegramInvitations).values({
    expectedUsername: "tester",
    tokenHash: "a".repeat(64),
    createdAt: new Date(0),
    expiresAt: new Date(1000),
    redeemedAt: new Date(500),
    redeemedUserId: "123",
  });
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await postgres.close();
});

it("preserves immutable worker input, per-part ordering and confirmed recall", async () => {
  const start = { ...input, originMessageId: "delivery-first:user" };
  const [first, duplicate] = await Promise.all([
    createChatTask(alice, start, route),
    createChatTask(alice, start, route),
  ]);
  expect(duplicate.id).toBe(first.id);
  const id = first.id;
  await createChatTask(alice, start, {
    ...route,
    dispatch: { ...route.dispatch, prompt: "changed" },
  });
  await expect(
    createChatTask(alice, start, { ...route, messageId: 60 })
  ).rejects.toThrow(/unavailable/u);
  expect(await claimTelegramTaskDelivery(bob, id, "ack")).toBeNull();
  expect(await claimTelegramTaskDelivery(alice, id, "result")).toBeNull();
  expect((await getPendingTelegramTaskDispatch(id, 2))?.dispatch.prompt).toBe(
    route.dispatch.prompt
  );
  expect(await isTelegramTaskWorkerActive(bob, id, 2, "worker")).toBe(false);
  const claims = await Promise.all([
    claimTelegramTaskDelivery(alice, id, "ack"),
    claimTelegramTaskDelivery(alice, id, "ack"),
  ]);
  const a = claims.find((c) => c !== null);
  expect(claims.filter(Boolean)).toHaveLength(1);
  if (!a) throw Error("Missing acknowledgement claim.");
  expect(await telegramTaskDeliveryParts(a, ["Acknowledged."])).toEqual([
    "Acknowledged.",
  ]);
  expect(await confirmTelegramTaskDelivery(a, 101, true)).toBe(true);
  expect(await confirmTelegramTaskDelivery(a, 101, true)).toBe(false);
  expect(await getTelegramTaskAcknowledgementState(alice, id, 2)).toBe(
    "delivered"
  );
  expect(await getTelegramTaskAcknowledgementState(bob, id, 2)).toBe(
    "suppressed"
  );
  expect((await getPendingTelegramTaskDispatch(id, 2))?.dispatch.prompt).toBe(
    route.dispatch.prompt
  );
  expect(await isTelegramTaskWorkerActive(bob, id, 2, "other")).toBe(false);
  expect(await isTelegramTaskWorkerActive(alice, id, 2, "bob-worker")).toBe(
    false
  );
  expect(await isTelegramTaskWorkerActive(alice, id, 3, "worker")).toBe(false);
  expect(await isTelegramTaskWorkerActive(alice, id, 2, "worker")).toBe(true);
  expect(await isTelegramTaskWorkerActive(alice, id, 2, "stale-worker")).toBe(
    false
  );
  expect(await getPendingTelegramTaskDispatch(id, 2)).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({
      status: "completed",
      finishedAt: new Date(),
      result: "Verified result.",
    })
    .where(eq(schema.chatTasks.id, id));

  const firstPart = await claimTelegramTaskDelivery(alice, id, "result", 2);
  if (!firstPart) throw Error("Missing result claim.");
  expect(await telegramTaskDeliveryParts(firstPart, ["A", "B"])).toEqual([
    "A",
    "B",
  ]);
  expect(await confirmTelegramTaskDelivery(firstPart, 102, true)).toBe(false);
  expect(await confirmTelegramTaskDelivery(firstPart, 102, false)).toBe(true);
  expect(await recentConfirmedTelegramResearch(alice, session)).toEqual([]);
  const second = await claimTelegramTaskDelivery(alice, id, "result");
  if (!second) throw Error("Missing next part.");
  expect(second.partIndex).toBe(1);
  expect(await telegramTaskDeliveryParts(second, ["New algorithm"])).toEqual([
    "A",
    "B",
  ]);
  expect(await failTelegramTaskDelivery(second, "retry", new Date(0))).toBe(
    true
  );
  const retry = await claimTelegramTaskDelivery(alice, id, "result");
  if (!retry) throw Error("Missing safe retry.");
  expect(retry.partIndex).toBe(1);
  expect(await confirmTelegramTaskDelivery(retry, 103, true)).toBe(true);
  expect(
    (
      await recentConfirmedTelegramResearch(alice, session, {
        replyMessageId: 102,
      })
    )[0]?.taskId
  ).toBe(id);
  expect(await recentConfirmedTelegramResearch(bob, session)).toEqual([]);
  expect(await recentConfirmedTelegramResearch(alice, "other")).toEqual([]);
  expect(await listPendingTelegramTaskDeliveries()).toEqual([]);
});

it("runs a worker during a rate-limited ACK, then releases a fast result only after the final receipt", async () => {
  const t = await createChatTask(
    alice,
    { ...input, originMessageId: "concurrent:user" },
    { ...route, topicId: 42 }
  );
  const early = await getPendingTelegramTaskDispatch(t.id, 2);
  if (!early) throw Error("Worker was not eligible at registration.");
  const attempt = await claimTelegramTaskDelivery(alice, t.id, "ack");
  if (!attempt) throw Error("Missing ACK attempt.");
  const retryAt = new Date(Date.now() + 90_000);
  expect(await failTelegramTaskDelivery(attempt, "retry", retryAt)).toBe(true);
  expect((await getPendingTelegramTaskDispatch(t.id, 2))?.registeredAt).toEqual(
    early.registeredAt
  );
  expect(
    await isTelegramTaskWorkerActive(alice, t.id, 2, "concurrent-worker")
  ).toBe(true);
  await database
    .update(schema.chatTasks)
    .set({
      status: "completed",
      finishedAt: new Date(),
      result: "Completed during ACK retry.",
    })
    .where(eq(schema.chatTasks.id, t.id));
  expect(await claimTelegramTaskDelivery(alice, t.id, "result")).toBeNull();
  expect(await claimTelegramTaskDelivery(alice, t.id, "ack")).toBeNull();
  expect(
    (await recentConfirmedTelegramResearch(alice, session)).map((x) => x.taskId)
  ).not.toContain(t.id);
  await database
    .update(schema.telegramTaskDeliveries)
    .set({ availableAt: new Date(0) })
    .where(eq(schema.telegramTaskDeliveries.taskId, t.id));
  const ack = await claimTelegramTaskDelivery(alice, t.id, "ack");
  if (!ack) throw Error("Expected retryable ACK.");
  await telegramTaskDeliveryParts(ack, ["first", "second"]);
  expect(await confirmTelegramTaskDelivery(ack, 401, false)).toBe(true);
  expect(await claimTelegramTaskDelivery(alice, t.id, "result")).toBeNull();
  const last = await claimTelegramTaskDelivery(alice, t.id, "ack");
  if (!last) throw Error("Missing final ACK part.");
  expect(await confirmTelegramTaskDelivery(last, 402, true)).toBe(true);
  const ready = await claimTelegramTaskDelivery(alice, t.id, "result");
  if (!ready) throw Error("Expected fast result after ACK receipt.");
  await telegramTaskDeliveryParts(ready, ["Result"]);
  expect(await confirmTelegramTaskDelivery(ready, 403, true)).toBe(true);
});

it.each(["uncertain", "suppressed"] as const)(
  "closes a bound revision after a terminal %s ACK",
  async (disposition) => {
    const t = await createChatTask(
      alice,
      { ...input, originMessageId: `terminal-${disposition}:user` },
      { ...route, topicId: 43 }
    );
    const ack = await claimTelegramTaskDelivery(alice, t.id, "ack");
    if (!ack) throw Error("Missing ACK.");
    expect(
      await isTelegramTaskWorkerActive(alice, t.id, 2, "in-flight-worker")
    ).toBe(true);
    expect(await failTelegramTaskDelivery(ack, disposition)).toBe(true);
    expect(
      await isTelegramTaskWorkerActive(alice, t.id, 2, "in-flight-worker")
    ).toBe(false);
    expect(await getPendingTelegramTaskDispatch(t.id, 2)).toBeNull();
    expect(await claimTelegramTaskDelivery(alice, t.id, "result")).toBeNull();
    const [task] = await database
      .select({ status: schema.chatTasks.status })
      .from(schema.chatTasks)
      .where(eq(schema.chatTasks.id, t.id));
    expect(task?.status).toBe("failed");
  }
);

it("starts a fresh worker revision while the original acknowledgement is in flight", async () => {
  const t = await createChatTask(
    alice,
    { ...input, originMessageId: "steered:user" },
    { ...route, topicId: 44 }
  );
  await database
    .update(schema.chatTasks)
    .set({ createdAt: new Date(0) })
    .where(eq(schema.chatTasks.id, t.id));
  const ack = await claimTelegramTaskDelivery(alice, t.id, "ack");
  if (!ack) throw Error("Missing ACK.");
  await telegramTaskDeliveryParts(ack, ["Ack"]);
  expect(await isTelegramTaskWorkerActive(alice, t.id, 2, "first-worker")).toBe(
    true
  );
  await reviseTelegramTask(
    alice,
    session,
    t.id,
    3,
    { ...route.dispatch, prompt: "revised" },
    null
  );
  const next = await getPendingTelegramTaskDispatch(t.id, 3);
  expect(next?.registeredAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  expect(await confirmTelegramTaskDelivery(ack, 404, true)).toBe(true);
  expect(await claimTelegramTaskDelivery(alice, t.id, "ack")).toBeNull();
  expect(await isTelegramTaskWorkerActive(alice, t.id, 2, "first-worker")).toBe(
    false
  );
  expect(
    await isTelegramTaskWorkerActive(alice, t.id, 3, "second-worker")
  ).toBe(true);
});

it("quarantines unknown sends without reissuing them and closes an abandoned acknowledgement", async () => {
  const task = await createChatTask(
    alice,
    { ...input, originMessageId: "delivery-abandoned:user" },
    { ...route, messageId: 64 }
  );
  const claim = await claimTelegramTaskDelivery(alice, task.id, "ack");
  if (!claim) throw Error("Missing claim.");
  expect(
    await isTelegramTaskWorkerActive(alice, task.id, 2, "abandoned-ack-worker")
  ).toBe(true);
  await database
    .update(schema.telegramTaskDeliveries)
    .set({ availableAt: sql`now() - interval '12 minutes'` })
    .where(eq(schema.telegramTaskDeliveries.taskId, task.id));
  expect(await listPendingTelegramTaskDeliveries()).toEqual([]);
  expect(await getTelegramTaskAcknowledgementState(alice, task.id, 2)).toBe(
    "uncertain"
  );
  expect(await claimTelegramTaskDelivery(alice, task.id, "ack")).toBeNull();
  expect(await confirmTelegramTaskDelivery(claim, 104, true)).toBe(false);
  const [state] = await database
    .select()
    .from(schema.telegramTaskDeliveries)
    .where(eq(schema.telegramTaskDeliveries.taskId, task.id));
  expect(state?.state).toBe("uncertain");
  const [taskState] = await database
    .select()
    .from(schema.chatTasks)
    .where(eq(schema.chatTasks.id, task.id));
  expect(taskState?.status).toBe("failed");
});

it("checks the current topic generation, invitation and session owner on registration and claim", async () => {
  const own = { ...input, originMessageId: "delivery-ownership:user" };
  await expect(createChatTask(bob, own, route)).rejects.toThrow(/recipient/u);
  const task = await createChatTask(alice, own, { ...route, messageId: 80 });
  await database
    .insert(schema.telegramConversationResets)
    .values({ ...alice, topicId: 4, messageId: 90 });
  expect(await claimTelegramTaskDelivery(alice, task.id, "ack")).toBeNull();
  expect(await listPendingTelegramTaskDeliveries()).toEqual([]);
  await expect(
    createChatTask(
      alice,
      { ...input, originMessageId: "stale:user" },
      { ...route, messageId: 100 }
    )
  ).rejects.toThrow(/unavailable/u);
  const next = await createChatTask(
    alice,
    { ...input, originMessageId: "new:user" },
    { ...route, messageId: 100, conversationStart: 90 }
  );
  await database
    .delete(schema.telegramInvitations)
    .where(eq(schema.telegramInvitations.redeemedUserId, "123"));
  expect(await claimTelegramTaskDelivery(alice, next.id, "ack")).toBeNull();
  expect(await listPendingTelegramTaskDeliveries()).toEqual([]);
});

it("selects only the requested task in this private account, topic and reset generation", async () => {
  vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
  const target = { ...route, topicId: 80, messageId: 82 };
  const a = await createChatTask(
    alice,
    { ...input, originMessageId: "for-stop-a" },
    target
  );
  const b = await createChatTask(
    alice,
    { ...input, originMessageId: "for-stop-b" },
    { ...target, messageId: 84 }
  );
  expect(await runningTelegramTasks(bob, 80, undefined, 100)).toEqual([]);
  expect(await runningTelegramTasks(alice, 80, 100, 120)).toEqual([]);
  expect(await runningTelegramTasks(alice, 81, undefined, 100)).toEqual([]);
  expect(await runningTelegramTasks(alice, 80, undefined, 80)).toEqual([]);
  expect(
    (await runningTelegramTasks(alice, 80, undefined, 100, a.id)).map(
      (row) => row.id
    )
  ).toEqual([a.id]);
  expect(
    (await runningTelegramTasks(alice, 80, undefined, 83)).map((row) => row.id)
  ).not.toContain(b.id);
});
