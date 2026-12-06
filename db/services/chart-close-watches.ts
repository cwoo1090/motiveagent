import { enqueueTelegramFinding } from "./telegram-finding-deliveries";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import {
  chartCloseWatches as watches,
  chatTasks,
  chats,
  db,
  priceCharts,
  webChatChartPublications as publications,
  webChatDeliveredTurns as delivered,
  webChatPilotEnrollments as enrollments,
} from "@db";
import {
  chartCloseObservationSchema,
  chartWatchContactDecisionSchema,
  type ChartCloseObservation,
  type ChartWatchContactDecision,
} from "@shared/personal-memory/chart-followup";
import { env } from "@shared/environment";
import type { AccessScope } from "@shared/identity/access-scope";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import type { PersonalReviewContext } from "@shared/personal-memory/review";
import {
  chartSnapshot,
  type PriceChartSnapshot,
} from "@shared/telegram-chart/contract";
import { lastBarClosed } from "@shared/telegram-chart/study-calculation";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import { loadPersonalReviewContext } from "./personal-review-context";
import { precedingDeliveredChart } from "./webchat-delivered";
import {
  canEnrollForReview,
  reviewChannel,
  reviewPilotOwner,
} from "./webchat-pilot";

interface Origin {
  namespace: string;
  scope: AccessScope;
  scopeKey: string;
  sessionId: string;
  turnId: string;
  chartId: string;
  period: number;
  userExcerpt: string;
  answerExcerpt: string;
}
const minute = 60_000;

async function originReceipt(tx: PersonalMemoryTransaction, origin: Origin) {
  const [row] = await tx
    .select({
      question: delivered.question,
      answers: delivered.answers,
      originMessageIds: delivered.originMessageIds,
      deliveredAt: delivered.deliveredAt,
      enrolledAt: enrollments.enrolledAt,
      chartCheckAt: delivered.chartCheckAt,
      chartCheckToken: delivered.chartCheckToken,
      sourceTurnId: delivered.chartSourceTurnId,
      original: priceCharts.snapshot,
    })
    .from(delivered)
    .innerJoin(
      priceCharts,
      and(
        eq(priceCharts.id, delivered.chartId),
        eq(priceCharts.workspaceId, delivered.workspaceId),
        eq(priceCharts.createdByUserId, delivered.userId)
      )
    )
    .innerJoin(
      enrollments,
      and(
        eq(enrollments.namespace, delivered.namespace),
        eq(enrollments.workspaceId, delivered.workspaceId),
        eq(enrollments.userId, delivered.userId),
        lte(enrollments.enrolledAt, delivered.deliveredAt)
      )
    )
    .where(
      and(
        eq(delivered.namespace, origin.namespace),
        eq(delivered.workspaceId, origin.scope.workspaceId),
        eq(delivered.userId, origin.scope.userId),
        eq(delivered.scopeKey, origin.scopeKey),
        eq(delivered.sessionId, origin.sessionId),
        eq(delivered.turnId, origin.turnId),
        eq(delivered.chartId, origin.chartId)
      )
    )
    .limit(1);
  if (row?.sourceTurnId) {
    const source = await precedingDeliveredChart(
      tx,
      origin.namespace,
      origin.scope,
      origin.scopeKey,
      origin.sessionId,
      row.deliveredAt,
      row.enrolledAt
    );
    if (
      source?.turnId !== row.sourceTurnId ||
      source.chartId !== origin.chartId
    )
      return undefined;
  }
  return row;
}

type Receipt = NonNullable<Awaited<ReturnType<typeof originReceipt>>>;

function originTurn(
  context: PersonalReviewContext,
  origin: Origin,
  receipt: Receipt
) {
  const turn = context.turns.find(
    (t) => t.sessionId === origin.sessionId && t.turnId === origin.turnId
  );
  if (turn?.answers.some((a) => a.includes(origin.answerExcerpt))) return turn;
  // A completed worker's retained receipt may be folded into the direct
  // exchange for the same user bubble. The result keeps its own delivery time.
  if (!origin.turnId.startsWith("task:")) return undefined;
  const task = context.findings.find(
    (f) =>
      f.sessionId === origin.sessionId &&
      f.id === origin.turnId &&
      f.text.includes(origin.answerExcerpt)
  );
  if (
    !task ||
    !context.turns.some(
      (t) =>
        t.sessionId === origin.sessionId &&
        t.originMessageIds.some((id) => receipt.originMessageIds.includes(id))
    )
  )
    return undefined;
  return {
    sessionId: origin.sessionId,
    turnId: origin.turnId,
    originMessageIds: receipt.originMessageIds,
    deliveredAt: receipt.deliveredAt.toISOString(),
    question: receipt.question,
    answers: [task.text],
  };
}

export async function queueChartCloseWatch(
  input: Origin & { dueAt: Date; candidateToken?: string },
  now = new Date()
) {
  if (
    !canEnrollForReview(input.scope) ||
    !Number.isInteger(input.period) ||
    input.period < 2 ||
    input.period > 1000 ||
    ![input.userExcerpt, input.answerExcerpt].every(
      (s) => s.trim() && s.length <= 600 && mayRetainWebChatText(s)
    )
  )
    return false;
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, input.scope);
    const receipt = await originReceipt(tx, input);
    if (
      receipt?.originMessageIds.length !== 1 ||
      !/^message:.+/u.test(receipt.originMessageIds[0] ?? "") ||
      !receipt.question.includes(input.userExcerpt) ||
      receipt.original.interval !== "1d" ||
      !(
        receipt.original.movingAverages.includes(input.period) ||
        receipt.original.studies.some(
          (study) =>
            study.type === "sma" && study.parameters.period === input.period
        )
      ) ||
      (input.candidateToken &&
        (receipt.chartCheckToken !== input.candidateToken ||
          !receipt.chartCheckAt ||
          receipt.chartCheckAt <= now))
    )
      return false;
    if (
      !receipt.answers.some((answer) => answer.includes(input.answerExcerpt))
    ) {
      if (!input.turnId.startsWith("task:")) return false;
      const [task] = await tx
        .select({ answer: chatTasks.result })
        .from(chatTasks)
        .where(
          and(
            eq(chatTasks.workspaceId, input.scope.workspaceId),
            eq(chatTasks.createdByUserId, input.scope.userId),
            eq(chatTasks.chatSessionId, input.sessionId),
            eq(chatTasks.status, "completed"),
            eq(chatTasks.chartId, input.chartId),
            sql`'task:' || ${chatTasks.id}::text || ':' || ${chatTasks.revision}::text = ${input.turnId}`
          )
        )
        .limit(1);
      if (!task?.answer?.includes(input.answerExcerpt)) return false;
    }
    const [added] = await tx
      .insert(watches)
      .values({
        ...input.scope,
        namespace: input.namespace,
        scopeKey: input.scopeKey,
        sessionId: input.sessionId,
        turnId: input.turnId,
        chartId: input.chartId,
        period: input.period,
        userExcerpt: input.userExcerpt,
        answerExcerpt: input.answerExcerpt,
        availableAt: input.dueAt,
      })
      .onConflictDoNothing()
      .returning({ id: watches.id });
    return Boolean(added);
  });
}

export async function claimChartCloseWatch(
  namespace: string,
  now = new Date()
) {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(watches)
      .where(
        and(
          eq(watches.namespace, namespace),
          reviewPilotOwner(watches.userId),
          inArray(watches.status, ["pending", "running"]),
          lte(watches.availableAt, now)
        )
      )
      .orderBy(asc(watches.availableAt), watches.id)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return null;
    const leaseToken = randomUUID();
    await tx
      .update(watches)
      .set({
        status: "running",
        leaseToken,
        availableAt: new Date(now.getTime() + 5 * minute),
      })
      .where(eq(watches.id, row.id));
    const {
      id,
      scopeKey,
      sessionId,
      turnId,
      chartId,
      period,
      userExcerpt,
      answerExcerpt,
      workspaceId,
      userId,
    } = row;
    return {
      namespace,
      scope: { workspaceId, userId },
      id,
      scopeKey,
      sessionId,
      turnId,
      chartId,
      period,
      userExcerpt,
      answerExcerpt,
      leaseToken,
    };
  });
}

type Job = NonNullable<Awaited<ReturnType<typeof claimChartCloseWatch>>>;
function leased(job: Job, now: Date) {
  return and(
    eq(watches.id, job.id),
    eq(watches.status, "running"),
    eq(watches.leaseToken, job.leaseToken),
    gt(watches.availableAt, now)
  );
}

export async function retryChartCloseWatch(
  job: Job,
  retryAt: Date,
  now = new Date()
) {
  await db
    .update(watches)
    .set({ status: "pending", leaseToken: null, availableAt: retryAt })
    .where(leased(job, now));
}

// The contact model sees the same retained conversation and published evidence
// used by periodic review. Re-read its basis under the member lock at commit.
async function currentInput(
  tx: PersonalMemoryTransaction,
  job: Job,
  now: Date
) {
  const [held] = await tx
    .select({ id: watches.id })
    .from(watches)
    .where(leased(job, now))
    .limit(1)
    .for("update");
  if (!held) return null;
  const receipt = await originReceipt(tx, job);
  if (
    receipt &&
    canEnrollForReview(job.scope) &&
    receipt.deliveredAt.getTime() >= now.getTime() - 30 * 24 * 60 * minute
  ) {
    const context = await loadPersonalReviewContext(tx, job, now);
    if (!context) {
      await tx
        .update(watches)
        .set({
          status: "pending",
          leaseToken: null,
          availableAt: new Date(now.getTime() + 15 * minute),
        })
        .where(eq(watches.id, job.id));
      return null;
    }
    const turn = originTurn(context, job, receipt);
    if (turn?.question.includes(job.userExcerpt)) {
      const fingerprint = createHash("sha256")
        .update(JSON.stringify([context.turns, context.findings, turn]))
        .digest("hex");
      return { original: receipt.original, context, turn, fingerprint };
    }
  }
  await tx
    .update(watches)
    .set({ status: "superseded", leaseToken: null })
    .where(eq(watches.id, job.id));
  return null;
}

export async function prepareChartCloseWatch(job: Job, now = new Date()) {
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    return currentInput(tx, job, now);
  });
}

interface Finding {
  observation: ChartCloseObservation;
  chart: PriceChartSnapshot;
}

function validateFinding(
  result: Finding,
  original: PriceChartSnapshot,
  period: number,
  originAt: string,
  now: Date
) {
  const observation = chartCloseObservationSchema.parse(result.observation);
  const chart = chartSnapshot.parse(result.chart);
  const last = chart.candles.at(-1);
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone: chart.timeZone,
    dateStyle: "short",
  });
  const t = Date.parse(observation.observedAt);
  const tail = chart.candles.slice(-period);
  const sma = tail.reduce((sum, candle) => sum + candle.close, 0) / period;
  const end =
    chart.candles.length -
    chart.candles.findIndex((b) => b.at === chart.visibleFrom) -
    1;
  const plotted = chart.studies.find(
    (study) => study.type === "sma" && study.parameters.period === period
  );
  const reading = plotted?.series
    .find((series) => series.key === "sma")
    ?.points.at(-1);
  const originalLast = original.candles.at(-1);
  const originDay = day.format(new Date(originAt));
  // Both renderer and calculation engine round the published SMA; allow its
  // decimal representation to differ by at most the engine's eighth decimal.
  if (
    !last ||
    chart.interval !== "1d" ||
    chart.symbol !== original.symbol ||
    chart.symbol !== observation.symbol ||
    chart.unit !== original.unit ||
    chart.unit !== observation.unit ||
    period !== observation.period ||
    chart.observedAt !== observation.observedAt ||
    t > now.getTime() ||
    !lastBarClosed(last.at, {
      interval: "1d",
      timeZone: chart.timeZone,
      observedAt: t,
    }) ||
    day.format(new Date(last.at)) !== observation.sessionDate ||
    observation.sessionDate < originDay ||
    (originalLast &&
      day.format(new Date(originalLast.at)) === originDay &&
      observation.sessionDate !== originDay) ||
    (plotted
      ? !reading || reading[0] !== end || reading[1] !== observation.sma
      : !chart.movingAverages.includes(period)) ||
    last.close !== observation.close ||
    tail.length !== period ||
    Math.abs(sma - observation.sma) >
      Math.max(1e-8, Math.abs(sma) * Number.EPSILON * period)
  ) {
    throw new Error(
      "The follow-up chart must show its verified close and moving average."
    );
  }
  return { chart, observation };
}

export async function finishChartCloseWatch(
  job: Job,
  fingerprint: string,
  input: ChartWatchContactDecision,
  result?: Finding,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const current = await currentInput(tx, job, now);
    if (!current) return false;
    if (current.fingerprint !== fingerprint) {
      await tx
        .update(watches)
        .set({ status: "pending", leaseToken: null, availableAt: now })
        .where(eq(watches.id, job.id));
      return false;
    }
    const decision = chartWatchContactDecisionSchema.parse(input);
    const checked =
      result &&
      validateFinding(
        result,
        current.original,
        job.period,
        current.turn.deliveredAt,
        now
      );
    if (decision.action === "send_now") {
      const [messageId] = current.turn.originMessageIds;
      if (
        !checked ||
        !messageId?.startsWith("message:") ||
        !mayRetainWebChatText(decision.text)
      )
        throw new Error(
          "A chart publication needs a retained user message and a verified chart."
        );
      const { chart, observation } = checked;
      const materialKey = JSON.stringify([
        chart.market,
        chart.symbol,
        observation.sessionDate,
        observation.period,
      ]);
      const [duplicate] = await tx
        .select({ id: publications.id })
        .from(publications)
        .where(
          and(
            eq(publications.namespace, job.namespace),
            eq(publications.workspaceId, job.scope.workspaceId),
            eq(publications.userId, job.scope.userId),
            eq(publications.scopeKey, job.scopeKey),
            eq(publications.materialKey, materialKey)
          )
        )
        .limit(1);
      if (!duplicate) {
        const [saved] = await tx
          .insert(priceCharts)
          .values({
            workspaceId: job.scope.workspaceId,
            createdByUserId: job.scope.userId,
            snapshot: chart,
          })
          .returning({ id: priceCharts.id });
        if (!saved) throw new Error("Could not persist the follow-up chart.");
        await tx.insert(publications).values({
          ...job.scope,
          id: job.id,
          namespace: job.namespace,
          scopeKey: job.scopeKey,
          sessionId: job.sessionId,
          originTurnId: job.turnId,
          originMessageId: messageId.slice(8) + ":user",
          originText: current.turn.question,
          originalChartId: job.chartId,
          chartId: saved.id,
          text: decision.text,
          observation,
          materialKey,
          createdAt: now,
        });
        await enqueueTelegramFinding(
          tx,
          job.namespace,
          job.scope,
          job.sessionId,
          "chart:" + job.id
        );
        await tx
          .update(chats)
          .set({
            updatedAt: sql`greatest(${chats.updatedAt},${now.toISOString()}::timestamptz)`,
          })
          .where(
            and(
              eq(chats.workspaceId, job.scope.workspaceId),
              eq(chats.sessionId, job.sessionId),
              eq(chats.channel, reviewChannel(job.scope))
            )
          );
      }
    }
    await tx
      .update(watches)
      .set({
        status: "decided",
        leaseToken: null,
        decision,
        observation: checked?.observation ?? null,
      })
      .where(eq(watches.id, job.id));
    return true;
  });
}
