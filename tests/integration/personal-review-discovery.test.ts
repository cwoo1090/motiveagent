import * as Environment from "@shared/environment";
import * as NoteNamespace from "@agent/lib/personal-note-namespace";
import * as Settings from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import { runPersonalReviews } from "@agent/lib/process-personal-reviews";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, afterAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  claimPersonalReview,
  preparePersonalReview,
  registerPersonalReviewScope,
} from "@db/services/personal-reviews";
import { claimSession } from "@db/services/sessions";
import { ensureScope } from "@db/services/scope";
import { recordWebChatDeliveredTurns } from "@db/services/webchat-delivered";

const client = new PGlite();
const database = drizzle(client, { schema });
const namespace = "review-test";
const scope = { workspaceId: "workspace", userId: "investor" };
const key = "private-memory";
const session = "conversation";
const minute = (offset: number) => new Date(Date.now() + 60_000 * offset);
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The test replaces only the PostgreSQL transport after applying the same migrations.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite implements the same PostgreSQL calls with an isolated database.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(scope);
  await claimSession(scope, session);
  await database.insert(schema.chats).values({
    workspaceId: scope.workspaceId,
    sessionId: session,
    channel: "channel:eve",
    title: "Review",
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

const completion = (finish_reason: string, content: string) =>
  Response.json({
    choices: [{ message: { role: "assistant", content }, finish_reason }],
  });

it.each([false, true])(
  "uses one model selection for all short exchanges and retries clipped output without acknowledging the suffix (clipped=%s)",
  async (clipped) => {
    await registerPersonalReviewScope(
      namespace,
      scope,
      key,
      session,
      minute(-60)
    );
    const n = clipped ? 35 : 160;
    await recordWebChatDeliveredTurns(
      namespace,
      scope,
      key,
      session,
      Array.from({ length: n }, (_, i) => ({
        turnId: String(i),
        originMessageIds: ["message:" + String(i)],
        relatedNoteIds: [],
        question: "Any relevant update?",
        answers: ["Still pending."],
        deliveredAt: new Date(minute(-50).getTime() + i),
      }))
    );
    const priorEnv = Environment.env;
    const environment = vi.spyOn(Environment, "env", "get").mockReturnValue({
      ...priorEnv,
      MOTIVE_PROACTIVE_REVIEW: "1",
      OPENROUTER_API_KEY: "isolated-test",
    });
    const ns = vi
      .spyOn(NoteNamespace, "runtimePersonalNoteNamespace")
      .mockReturnValue(namespace);
    const model = vi
      .spyOn(Settings, "getGatewayModel")
      .mockResolvedValue(openRouterHydrogen.id);
    const answer = JSON.stringify({
      choices: [
        {
          action: "wait",
          turn: null,
          reason: "Await a relevant update.",
          question: null,
          checkPlan: null,
          condition: "A new filing.",
          differenceFromPrior: null,
          noteIndexes: [],
          dreamIndexes: [],
        },
      ],
    });
    const api = vi.fn<typeof fetch>();
    if (clipped) api.mockResolvedValueOnce(completion("length", answer));
    api.mockImplementation(async () => completion("stop", answer));
    vi.stubGlobal("fetch", api);
    try {
      await runPersonalReviews();
      const prefix = clipped ? Math.floor(n / 2) : n;
      expect(
        await database.select().from(schema.personalReviewedTurns)
      ).toHaveLength(prefix);
      expect(
        await database.select().from(schema.personalReviewRuns)
      ).toHaveLength(1);
      expect(api).toHaveBeenCalledTimes(clipped ? 2 : 1);
      const remaining = await claimPersonalReview(namespace, minute(1));
      const tail =
        remaining &&
        (await preparePersonalReview(remaining, minute(1))).context?.turns.map(
          (t) => t.turnId
        );
      expect(tail ?? []).toEqual(
        Array.from({ length: n - prefix }, (_, i) => String(i + prefix))
      );
    } finally {
      vi.unstubAllGlobals();
      environment.mockRestore();
      ns.mockRestore();
      model.mockRestore();
    }
  }
);
