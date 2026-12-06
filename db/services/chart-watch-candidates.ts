import { reviewPilotOwner } from "./webchat-pilot";
import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, gte, isNull, lt, lte } from "drizzle-orm";
import {
  chatTasks,
  db,
  priceCharts,
  webChatDeliveredTurns as turns,
  webChatPilotEnrollments as enrollments,
} from "@db";
import { env } from "@shared/environment";
import type { AccessScope } from "@shared/identity/access-scope";
import { chartSnapshot } from "@shared/telegram-chart/contract";
import { z } from "zod";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";

type ReceiptKey = Pick<
  typeof turns.$inferSelect,
  "namespace" | "scopeKey" | "sessionId" | "turnId"
> & { scope: AccessScope; chartId: string };

function candidateKey({
  namespace,
  scope,
  scopeKey,
  sessionId,
  turnId,
  chartId,
}: ReceiptKey) {
  return and(
    eq(turns.namespace, namespace),
    eq(turns.workspaceId, scope.workspaceId),
    eq(turns.userId, scope.userId),
    eq(turns.scopeKey, scopeKey),
    eq(turns.sessionId, sessionId),
    eq(turns.turnId, turnId),
    eq(turns.chartId, chartId)
  );
}

async function answerText(
  tx: PersonalMemoryTransaction,
  key: ReceiptKey,
  answers: string[]
) {
  if (answers.length) return answers;
  // A worker receipt keeps the genuine user question. Its answer is on the
  // accepted revision of the completed task that delivered this very chart.
  const match = /^task:([^:]+):(\d+)$/u.exec(key.turnId);
  if (!match) return [];
  const taskId = z.uuid().safeParse(match[1]).data;
  if (!taskId) return [];
  const [task] = await tx
    .select({ answer: chatTasks.result })
    .from(chatTasks)
    .where(
      and(
        eq(chatTasks.id, taskId),
        eq(chatTasks.revision, Number(match[2])),
        eq(chatTasks.status, "completed"),
        eq(chatTasks.chatSessionId, key.sessionId),
        eq(chatTasks.workspaceId, key.scope.workspaceId),
        eq(chatTasks.createdByUserId, key.scope.userId),
        eq(chatTasks.chartId, key.chartId)
      )
    )
    .limit(1);
  return task?.answer ? [task.answer] : [];
}

// The candidate is the receipt for the exact chart WebChat rendered. Its
// clock is set in the same transaction as the answer (including worker replies).
export async function claimChartWatchCandidate(
  namespace: string,
  now = new Date()
) {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        workspaceId: turns.workspaceId,
        userId: turns.userId,
        scopeKey: turns.scopeKey,
        sessionId: turns.sessionId,
        turnId: turns.turnId,
        sourceTurn: turns.chartSourceTurnId,
        enrolledAt: enrollments.enrolledAt,
        originMessageIds: turns.originMessageIds,
        deliveredAt: turns.deliveredAt,
        question: turns.question,
        answers: turns.answers,
        chartId: priceCharts.id,
        snapshot: priceCharts.snapshot,
      })
      .from(turns)
      .innerJoin(
        enrollments,
        and(
          eq(enrollments.namespace, turns.namespace),
          eq(enrollments.workspaceId, turns.workspaceId),
          eq(enrollments.userId, turns.userId),
          lte(enrollments.enrolledAt, turns.deliveredAt)
        )
      )
      .innerJoin(
        priceCharts,
        and(
          eq(priceCharts.id, turns.chartId),
          eq(priceCharts.workspaceId, turns.workspaceId),
          eq(priceCharts.createdByUserId, turns.userId)
        )
      )
      .where(
        and(
          eq(turns.namespace, namespace),
          reviewPilotOwner(turns.userId),
          lte(turns.chartCheckAt, now)
        )
      )
      .orderBy(asc(turns.chartCheckAt), asc(turns.deliveredAt))
      .limit(1)
      .for("update", { of: turns, skipLocked: true });
    if (!row) return null;
    const {
      workspaceId,
      userId,
      scopeKey,
      sessionId,
      turnId,
      chartId,
      deliveredAt,
      question,
      originMessageIds,
    } = row;
    const scope = { workspaceId, userId };
    const key = { namespace, scope, scopeKey, sessionId, turnId, chartId };
    const candidateToken = randomUUID();
    await tx
      .update(turns)
      .set({
        chartCheckAt: new Date(now.getTime() + 5 * 60_000),
        chartCheckToken: candidateToken,
      })
      .where(candidateKey(key));
    const answers = await answerText(tx, key, row.answers);
    let previous: { question: string; answers: string[] } | null = null;
    if (row.sourceTurn) {
      const priorKey = { ...key, turnId: row.sourceTurn };
      const [prior] = await tx
        .select({
          question: turns.question,
          answers: turns.answers,
          originMessageIds: turns.originMessageIds,
        })
        .from(turns)
        .where(
          and(
            candidateKey(priorKey),
            isNull(turns.chartSourceTurnId),
            gte(turns.deliveredAt, row.enrolledAt),
            lt(turns.deliveredAt, deliveredAt)
          )
        )
        .limit(1);
      if (prior?.originMessageIds.length === 1)
        previous = {
          question: prior.question,
          answers: await answerText(tx, priorKey, prior.answers),
        };
    }
    const chart =
      row.sourceTurn && !previous
        ? null
        : (chartSnapshot.safeParse(row.snapshot).data ?? null);
    return {
      ...key,
      candidateToken,
      question,
      answers,
      previous,
      originMessageIds,
      deliveredAt,
      chart,
    };
  });
}

type Candidate = NonNullable<
  Awaited<ReturnType<typeof claimChartWatchCandidate>>
>;

export async function settleChartWatchCandidate(
  job: Candidate,
  retry = false,
  now = new Date()
) {
  await db
    .update(turns)
    .set({
      chartCheckAt: retry ? new Date(now.getTime() + 5 * 60_000) : null,
      chartCheckToken: retry ? null : job.candidateToken,
    })
    .where(
      and(
        candidateKey(job),
        eq(turns.chartCheckToken, job.candidateToken),
        gt(turns.chartCheckAt, now)
      )
    );
}
