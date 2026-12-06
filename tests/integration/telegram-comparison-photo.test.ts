import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import * as renderer from "@db/services/comparison-image/render";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { claimSession } from "@db/services/sessions";
import { ensureScope } from "@db/services/scope";
import {
  claimComparisonRender,
  finishComparisonRender,
  registerComparisonImage,
} from "@db/services/comparison-images";
import { stageTelegramComparison } from "@db/services/telegram-comparison-photos";
import {
  createChatTask,
  finishChatTask,
  setChatTaskSession,
} from "@db/services/chat-tasks";
import {
  claimTelegramTaskDelivery,
  telegramTaskDeliveryParts,
  confirmTelegramTaskDelivery,
} from "@db/services/telegram-task-delivery";
import { deliverTelegramTaskResult } from "@agent/lib/telegram-task-delivery";
import { recoverTelegramComparisonPhotos } from "@agent/lib/telegram/comparison-photo";
import { readTelegramMessageAnchor } from "@db/services/telegram-message-anchors";

const postgres = new PGlite();
const database = drizzle(postgres, { schema });
const scope = accessScopeForUser("telegram:123");
const topicId = 42;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBh8AAAAASUVORK5CYII=",
  "base64"
);
const spec = {
  kind: "bar" as const,
  title: "삼성전자 분기별 영업이익률",
  data: {
    columns: ["분기", "영업이익률 (%)"],
    rows: [
      ["1분기", 10],
      ["2분기", 12],
    ],
  },
};
const queue = schema.telegramComparisonPhotos;
async function imageState(id: string) {
  return (
    await database
      .select({ state: queue.state })
      .from(queue)
      .where(eq(queue.imageId, id))
  )[0]?.state;
}
async function finishPng(id: string) {
  const job = await claimComparisonRender(scope, id);
  if (!job?.lease) throw new Error("missing render");
  await finishComparisonRender(scope, id, job.lease, png);
}
async function stageReady(replyMessageId: number, topic = topicId) {
  const sessionId = randomUUID();
  const id = await registerComparisonImage(scope, sessionId, "figure", spec);
  await finishPng(id);
  expect(
    await stageTelegramComparison(
      scope,
      sessionId,
      { callId: "figure" },
      { replyMessageId, topicId: topic }
    )
  ).toBe(id);
  return id;
}
const response = (id: number) =>
  Response.json({ ok: true, result: { message_id: id } });
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: PGlite uses the production schema and Drizzle queries with an isolated driver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Replace only the database driver for these integration checks.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await ensureScope(scope);
  vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "999:test");
}, 20000);
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await postgres.close();
});

it("commits the worker text before rendering completes and replies to the first body message exactly once", async () => {
  const root = randomUUID(),
    worker = randomUUID();
  await claimSession(scope, root);
  const task = await createChatTask(
    scope,
    {
      chatSessionId: root,
      originMessageId: "input:user",
      originText: "재무제표 분석",
      title: "재무제표",
      revision: 1,
    },
    {
      chatId: "123",
      topicId,
      messageId: 33,
      conversationStart: null,
      acknowledgement: "확인할게요.",
      dispatch: { prompt: "재무제표", calculationOnly: false },
    }
  );
  const ack = await claimTelegramTaskDelivery(scope, task.id, "ack");
  if (!ack) throw new Error("missing acknowledgement");
  await telegramTaskDeliveryParts(ack, ["확인할게요."]);
  await confirmTelegramTaskDelivery(ack, 40, true);
  await setChatTaskSession(task.id, worker, { revision: 1 });
  const id = await registerComparisonImage(scope, worker, "figure", spec);
  await finishChatTask(
    task.id,
    1,
    "completed",
    "영업이익률이 2%p 높아졌어요.",
    null,
    { sessionId: worker, scope, comparisonImageId: id }
  );
  const gate = Promise.withResolvers<undefined>();
  const render = vi
    .spyOn(renderer, "renderComparisonImage")
    .mockImplementation(async () => {
      await gate.promise;
      await finishPng(id);
    });
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(81))
    .mockResolvedValueOnce(response(82));
  vi.stubGlobal("fetch", send);
  try {
    expect(await deliverTelegramTaskResult(scope, task.id, 1)).toBe(
      "delivered"
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe(
      "https://api.telegram.org/bot999:test/sendMessage"
    );
    await vi.waitFor(() => {
      expect(render).toHaveBeenCalledWith(scope, id);
    });
    gate.resolve(undefined);
    await vi.waitFor(async () => {
      expect(await imageState(id)).toBe("sent");
    });
    await recoverTelegramComparisonPhotos();
    expect(send).toHaveBeenCalledTimes(2);
    const [url, options] = send.mock.calls[1] ?? [];
    expect(url).toBe("https://api.telegram.org/bot999:test/sendPhoto");
    const form = options?.body;
    if (!(form instanceof FormData)) throw new Error("expected a PNG upload");
    expect(form.get("chat_id")).toBe("123");
    expect(form.get("message_thread_id")).toBe(String(topicId));
    expect(form.get("reply_parameters")).toBe(
      JSON.stringify({ message_id: 81, allow_sending_without_reply: false })
    );
    const blob = form.get("photo");
    if (!(blob instanceof Blob)) throw new Error("expected binary PNG");
    expect(blob.type).toBe("image/png");
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(png);
    await vi.waitFor(async () => {
      expect(
        (await readTelegramMessageAnchor(scope, topicId, 0, "82"))?.taskId
      ).toBe(task.id);
    });
  } finally {
    gate.resolve(undefined);
    render.mockRestore();
  }
});

it("recovers concurrent or replayed main-chat receipts and retries a definite 429 once due", async () => {
  const id = await stageReady(91);
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { ok: false, error_code: 429, parameters: { retry_after: 8 } },
        { status: 429 }
      )
    )
    .mockResolvedValueOnce(response(92));
  vi.stubGlobal("fetch", send);
  await Promise.all([
    recoverTelegramComparisonPhotos(),
    recoverTelegramComparisonPhotos(),
  ]);
  expect(await imageState(id)).toBe("pending");
  expect(send).toHaveBeenCalledTimes(1);
  await recoverTelegramComparisonPhotos();
  expect(send).toHaveBeenCalledTimes(1);
  await database
    .update(queue)
    .set({ availableAt: new Date(0) })
    .where(eq(queue.imageId, id));
  await recoverTelegramComparisonPhotos();
  expect(await imageState(id)).toBe("sent");
  await recoverTelegramComparisonPhotos();
  expect(send).toHaveBeenCalledTimes(2);
});
it("suppresses a reset topic, refuses a foreign session and does not resend a potentially accepted upload", async () => {
  const stale = await stageReady(101, 99);
  await database
    .insert(schema.telegramConversationResets)
    .values({ ...scope, topicId: 99, messageId: 102 });
  const uncertain = await stageReady(103);
  expect(
    await stageTelegramComparison(
      scope,
      "wrong-session",
      { id: uncertain },
      { topicId, replyMessageId: 104 }
    )
  ).toBeUndefined();
  expect(
    await stageTelegramComparison(
      accessScopeForUser("telegram:456"),
      "wrong-session",
      { id: uncertain },
      { topicId, replyMessageId: 104 }
    )
  ).toBeUndefined();
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new Error("lost receipt"));
  vi.stubGlobal("fetch", send);
  await recoverTelegramComparisonPhotos();
  await recoverTelegramComparisonPhotos();
  expect(await imageState(stale)).toBe("suppressed");
  expect(await imageState(uncertain)).toBe("uncertain");
  expect(send).toHaveBeenCalledTimes(1);
});
