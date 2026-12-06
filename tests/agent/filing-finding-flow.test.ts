import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { listChatFindings } from "@db/services/chat-findings";
import * as findingStore from "@db/services/chat-findings";
import { backfillWebChatDelivery } from "@agent/lib/webchat-delivery-context";
import { saveChat } from "@db/services/chats";
import { observeDartFeed } from "@db/services/dart-filings";
import { registerFilingMemoryScope } from "@db/services/filing-reviews";
import {
  readPersonalNote,
  savePersonalNote,
} from "@db/services/personal-notes";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import { selectGatewayModel } from "@db/services/settings";
import { recordWebChatDeliveredTurns } from "@db/services/webchat-delivered";
import {
  listDartSupplyFilings,
  readDartSupplyFiling,
} from "@agent/lib/filings/dart";
import { runDartFilingResearch } from "@agent/lib/filings/process";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { openRouterHydrogen } from "@shared/chat/models";
import type * as Environment from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock("@agent/lib/filings/dart");
// This old thread has a durable answer but its Eve stream is gone.
vi.mock("@agent/lib/webchat-delivery-context", () => ({
  backfillWebChatDelivery: vi.fn<typeof backfillWebChatDelivery>(),
  refreshWebChatDelivery: async () => true,
}));
vi.mock("@shared/environment", async (original) => {
  const { env } = await original<typeof Environment>();
  return {
    env: {
      ...env,
      MOTIVE_DART_RESEARCH: "1",
      OPENROUTER_API_KEY: "unused-local-fixture",
    },
  };
});

const client = new PGlite();
const database = drizzle(client, { schema });
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The isolated PostgreSQL driver runs the application's real schema and transactions.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Replace only the Drizzle transport for this suite.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await client.close();
});

it("publishes a sourced change into the dormant original WebChat and restores it once on every subsequent read", async () => {
  const namespace = runtimePersonalNoteNamespace();
  const scope = accessScopeForUser("better-auth:synthetic-investor");
  const original = "original-webchat";
  const second = "another-webchat";
  const key = "private-scope";
  const id = randomUUID();
  const question = "SK하이닉스의 실제 장비 발주가 있었는지 알고 싶어.";
  const lastAnswer =
    "설비투자 계획만 확인했고 장비사 발주는 아직 미확인입니다.";
  const finding =
    "지난번에는 설비투자 계획만 확인했는데, 이번 공시에서 SK하이닉스의 후공정 장비 발주가 확인됐습니다.";
  const remaining = "납품과 매출 인식은 아직 확인되지 않았습니다.";
  const since = new Date(Date.now() - 3_600_000);
  const released = new Date(Date.now() - 60_000);
  await ensureScope(scope);
  for (const session of [original, second]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Register and save each session in its natural order.
    await claimSession(scope, session);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Chat creation validates that session's ownership.
    await saveChat(scope, {
      sessionId: session,
      title: session,
      channel: "channel:eve",
    });
  }
  await registerFilingMemoryScope(namespace, scope, key, original, since);
  await selectGatewayModel(scope, openRouterHydrogen.id);
  const sourceId = "message:initial-question";
  await savePersonalNote(
    scope,
    key,
    {
      id,
      expectedRevision: 0,
      kind: "research",
      title: "하이닉스 장비 발주",
      body: "총설비투자만 확인. 발주는 미확인.",
      sources: [
        {
          kind: "user_message",
          sourceId,
          sessionId: original,
          text: question,
          observedAt: since.toISOString(),
        },
      ],
    },
    "first-save"
  );
  await database
    .update(schema.personalNotes)
    .set({ updatedAt: since })
    .where(eq(schema.personalNotes.id, id));
  await recordWebChatDeliveredTurns(namespace, scope, key, original, [
    {
      turnId: "first",
      originMessageIds: [sourceId],
      relatedNoteIds: [id],
      question,
      answers: [lastAnswer],
      deliveredAt: since,
    },
  ]);
  await observeDartFeed(namespace, [], since);

  const receiptId = "20261201000123";
  const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
  const header = {
    receiptId,
    url,
    issuer: "새봄장비",
    title: "단일판매ㆍ공급계약체결",
    publishedAt: released.toISOString(),
  };
  const rows = ["계약상대방 SK하이닉스", "계약내용 후공정 장비 확정 공급계약"];
  vi.mocked(listDartSupplyFilings).mockResolvedValue([header]);
  vi.mocked(readDartSupplyFiling).mockResolvedValue({
    ...header,
    documentUrl: `https://dart.fss.or.kr/report/viewer.do?rcpNo=${receiptId}&dcmNo=123456`,
    counterparties: ["SK하이닉스"],
    passages: rows,
  });
  const provider = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({
              choice: {
                action: "append",
                target: 0,
                finding,
                stillOpen: remaining,
                evidence: rows.map((excerpt, sourceIndex) => ({
                  sourceIndex,
                  excerpt,
                })),
              },
              userQuote: question,
              delivery: {
                action: "notify",
                baselineIndex: 0,
                baselineQuote: lastAnswer,
                deltaSourceIndex: 1,
              },
            }),
          },
          finish_reason: "stop",
        },
      ],
    })
  );
  vi.stubGlobal("fetch", provider);
  // An unrelated assistant message cannot stand in for the missing old answer.
  // A successful repair makes the durable receipt for the user's real question visible.
  vi.spyOn(findingStore, "readFilingDeliveryContext").mockResolvedValueOnce({
    origin: { sourceId, text: question },
    sessionId: original,
    messages: [
      {
        id: "unrelated",
        text: "재고 회전율은 다음에 확인하기로 했습니다.",
        related: false,
        deliveredAt: since.toISOString(),
      },
    ],
    fingerprint: "before-recovery",
  });
  await runDartFilingResearch();
  expect(backfillWebChatDelivery).toHaveBeenCalledWith(
    namespace,
    scope,
    key,
    original,
    sourceId
  );
  const published = await listChatFindings(namespace, scope, original);
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({
    sourceUrl: url,
    originMessageId: "initial-question:user",
  });
  expect(published[0]?.text).toContain(finding);
  expect(published[0]?.text).toContain(remaining);
  expect((await readPersonalNote(scope, key, id))?.revision).toBe(2);
  expect(await listChatFindings(namespace, scope, second)).toEqual([]);
  expect(
    await listChatFindings(
      namespace,
      accessScopeForUser("better-auth:someone-else"),
      original
    )
  ).toEqual([]);
  await runDartFilingResearch();
  expect(await listChatFindings(namespace, scope, original)).toEqual(published);
  expect(provider).toHaveBeenCalledOnce();
});
