import { reviewQuestionClosure } from "./review-closure";
import { calls, emptySessionView, foldEvents } from "eve/events";
import type { ScheduleToFn } from "eve/schedules";
import chatTaskChannel from "@agent/channels/chat-task";
import { privateResearchResultSchema } from "@agent/tools/finish-personal-review";
import { workerPublicDocuments } from "@agent/lib/personal-note-evidence";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { executeReviewResearch } from "@agent/lib/review-research/execute";
import {
  claimPersonalReviewResearch,
  failPersonalReviewResearch,
  finishPersonalReviewResearch,
} from "@db/services/personal-review-research";
import { env } from "@shared/environment";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import { reviewResearchResultSchema } from "@shared/personal-memory/review-research";

async function investigateWithWorker(
  to: ScheduleToFn,
  job: NonNullable<Awaited<ReturnType<typeof claimPersonalReviewResearch>>>,
  signal: AbortSignal
) {
  const { decision, scope, runId, leaseToken } = job;
  const {
    firstComparison,
    stopWhen,
    followUp,
    unavailableWhen,
    answerExcerpt,
  } = decision.checkPlan;
  const assignment = JSON.stringify({
    question: decision.question,
    firstComparison,
    stopWhen,
    followUp: followUp && { when: followUp.when, check: followUp.check },
    unavailableWhen,
    previousAnswer: answerExcerpt,
    reviewedAt: job.reviewedAt.toISOString(),
  });
  const baseline = { ...decision.origin, answerExcerpt };
  if (!mayRetainWebChatText(assignment)) {
    return reviewResearchResultSchema.parse({
      status: "held",
      baseline,
      steps: [],
      summary: "공개 자료만으로 전달할 수 있는 조사 요청인지 확인하지 못했다.",
      limitation: "기존 대화의 비공개 내용을 조사 워커에 전달하지 않았다.",
    });
  }
  signal.throwIfAborted();
  const worker = await to(chatTaskChannel, { taskId: runId }).send(assignment, {
    auth: {
      authenticator: "personal-review-worker",
      issuer: "open-instinct",
      principalType: "user",
      principalId: scope.userId,
      attributes: {
        workspaceId: scope.workspaceId,
        chatTaskId: runId,
        chatTaskRevision: leaseToken,
      },
    },
    idempotencyKey: `personal-review:${runId}:${leaseToken}`,
  });
  const events = [];
  for await (const event of worker.stream({ signal })) {
    events.push(event);
    if (event.type === "turn.paused" || event.type === "session.ended") break;
    if (event.type !== "turn.settled") continue;
    if (event.data.outcome !== "completed") break;
    const view = foldEvents(emptySessionView(), events);
    const completed = calls(view, {
      kind: "tool",
      name: "finish-personal-review",
      turnId: event.data.turnId,
    }).findLast((call) => call.outcome === "completed");
    // Finishes from older workers may still include model-authored citations.
    const result = privateResearchResultSchema.strip().parse(completed?.output);
    const documents = workerPublicDocuments(
      view,
      worker.sessionId,
      runId,
      leaseToken
    );
    const steps = documents.flatMap((passages) => {
      const first = passages[0];
      if (!first) return [];
      return [
        {
          tool: "public_source_read",
          source: { url: first.url, retrievedAt: first.observedAt },
          excerpts: passages.map((read) => read.text),
          values: [],
          calculation: null,
        },
      ];
    });
    return reviewResearchResultSchema.parse({
      method: "public_research",
      status: result.status,
      baseline,
      steps,
      summary: mayRetainWebChatText(result.summary)
        ? result.summary
        : "조사 요약에 비공개 정보가 포함되어 보관하지 않았다.",
      limitation: mayRetainWebChatText(result.limitation)
        ? result.limitation
        : "조사 한계에 비공개 정보가 포함되어 보관하지 않았다.",
    });
  }
  throw new Error("The private research worker did not finish its assignment.");
}

export async function runPersonalReviewResearch(to: ScheduleToFn) {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return;
  const job = await claimPersonalReviewResearch(runtimePersonalNoteNamespace());
  if (!job) return;
  try {
    const abortSignal = AbortSignal.timeout(180_000);
    const closed = await reviewQuestionClosure(
      job.scope,
      job.decision,
      job.turn,
      job.context,
      abortSignal
    );
    const result =
      closed ??
      (job.decision.checkPlan.kind === "other"
        ? await investigateWithWorker(to, job, abortSignal)
        : await executeReviewResearch({
            decision: job.decision,
            turn: job.turn,
            asOf: job.reviewedAt,
            abortSignal,
          }));
    await finishPersonalReviewResearch(job, result);
  } catch {
    console.warn("[personal-review] private research failed");
    await failPersonalReviewResearch(job);
  }
}
