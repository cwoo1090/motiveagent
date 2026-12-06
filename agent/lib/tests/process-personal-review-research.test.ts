import { evidenceRefPrefix } from "@agent/lib/evidence-references";
import type { SessionStreamEvent } from "eve/client";
import type { Fact } from "eve/events";
import type { ScheduleToFn } from "eve/schedules";
import { beforeEach, expect, it, vi } from "vitest";
import chatTaskChannel from "@agent/channels/chat-task";
import { runPersonalReviewResearch } from "@agent/lib/process-personal-review-research";
import {
  claimPersonalReviewResearch,
  failPersonalReviewResearch,
  finishPersonalReviewResearch,
} from "@db/services/personal-review-research";
import type * as Environment from "@shared/environment";

vi.mock("@shared/environment", async (original) => {
  const { env } = await original<typeof Environment>();
  return { env: { ...env, MOTIVE_PROACTIVE_REVIEW: "1" } };
});
vi.mock("@db/services/personal-review-research", () => ({
  claimPersonalReviewResearch: vi.fn<typeof claimPersonalReviewResearch>(),
  failPersonalReviewResearch: vi.fn<typeof failPersonalReviewResearch>(),
  finishPersonalReviewResearch: vi.fn<typeof finishPersonalReviewResearch>(),
}));

const url = "https://www.sec.gov/Archives/test.htm";
const passage =
  "Confirmed contract amount | 48,000,000 won\nBuyer | Test issuer\nFinal delivery deadline | June 30";
const displayedPassages = [
  "Confirmed contract amount | 48,000,000 won",
  "Final delivery deadline | June 30",
];
const summary =
  "The issuer ordered equipment for 48 million won, due by the end of June.";
const limitation = "The delivery date can change by agreement.";
const reviewedAt = new Date("2026-02-02T01:00:00Z");
const origin = { sessionId: "origin-chat", turnId: "origin-turn" };
const answerExcerpt = "The filing date has not been established.";
const runId = "12120587-54dc-4e2b-a947-e9fd63eccf46";
const leaseToken = "b692c9c8-c8b8-4d32-978f-bdfab270093f";
const scope = { userId: "telegram:123", workspaceId: "workspace" };
const turn = {
  ...origin,
  originMessageIds: ["message:origin"],
  deliveredAt: reviewedAt.toISOString(),
  question: "Was the quarterly report published?",
  answers: [answerExcerpt],
};
const job = {
  namespace: "test",
  scopeKey: "test-key",
  scope,
  runId,
  leaseToken,
  reviewedAt,
  turn,
  context: { turns: [turn], notes: [], dreams: [], previous: [], findings: [] },
  decision: {
    action: "investigate",
    origin,
    reason: "The filing date is unresolved.",
    question: turn.question,
    method: "Look up the public filing.",
    stopCondition: "The filing date is identified.",
    checkPlan: {
      kind: "other",
      issuer: null,
      period: null,
      userExcerpt: "quarterly report",
      answerExcerpt,
      firstComparison: "Check SEC EDGAR for the filing date.",
      stopWhen: "The filing date is identified.",
      followUp: null,
      unavailableWhen: "The public filing is unavailable.",
    },
  },
} satisfies NonNullable<
  Awaited<ReturnType<typeof claimPersonalReviewResearch>>
>;

function workerStream(
  read: "opened" | "legacy" | "wrong lease" | "failed" | "search only"
) {
  const turnId = "private-turn";
  const run = { turnId, runId: "model-run" };
  const facts: Fact[] = [
    {
      type: "turn.started",
      data: { turnId, follows: null, cause: { deliveryId: "delivery" } },
    },
    { type: "model.requested", data: { runId: run.runId, owner: { turnId } } },
    {
      type: "call.requested",
      scope: run,
      data: {
        callId: "fetch",
        owner: { runId: run.runId },
        capability: {
          kind: "tool",
          name: read === "search only" ? "exa_search" : "web_fetch",
        },
        input: { url },
      },
    },
    {
      type: "call.settled",
      scope: run,
      data: {
        callId: "fetch",
        outcome: read === "failed" ? "failed" : "completed",
        output: {
          url,
          content: passage,
          contentType: "text/plain",
          truncated: false,
          ...(read === "opened" && {
            evidence: {
              prefix: evidenceRefPrefix("private-worker", "fetch"),
              groups: displayedPassages.map((text) => [text]),
            },
          }),
          fetchScope: {
            taskId: runId,
            revision: read === "wrong lease" ? "other" : leaseToken,
          },
        },
      },
    },
    {
      type: "call.requested",
      scope: run,
      data: {
        callId: "complete",
        owner: { runId: run.runId },
        capability: { kind: "tool", name: "finish-personal-review" },
        input: {},
      },
    },
    {
      type: "call.settled",
      scope: run,
      data: {
        callId: "complete",
        outcome: "completed",
        output: {
          status: "completed",
          summary,
          limitation,
          ...(read === "legacy" && {
            findings: [
              {
                url: "https://example.org/unopened",
                quote: "a fabricated quote",
                observation: "unsupported",
              },
            ],
          }),
        },
      },
    },
    {
      type: "turn.settled",
      data: { turnId, outcome: "completed" },
    },
  ];
  return async function* (): AsyncGenerator<SessionStreamEvent> {
    for (const [line, fact] of facts.entries()) {
      yield {
        ...fact,
        meta: {
          at: reviewedAt.toISOString(),
          endOfLine: true,
          position: { line, index: 0 },
        },
      };
    }
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(claimPersonalReviewResearch).mockResolvedValue(job);
});

it.each(["opened", "legacy", "wrong lease", "failed", "search only"] as const)(
  "persists the worker report and attaches only successful assignment reads (%s)",
  async (read) => {
    type WorkerDelivery = Awaited<ReturnType<ReturnType<ScheduleToFn>["send"]>>;
    const send = vi.fn<ReturnType<ScheduleToFn>["send"]>().mockResolvedValue({
      sessionId: "private-worker",
      deliveryId: "delivery",
      stream: workerStream(read),
      result: vi.fn<WorkerDelivery["result"]>(),
    });
    const to = vi.fn<ScheduleToFn>(() => ({ send }));
    await runPersonalReviewResearch(to);
    expect(to).toHaveBeenCalledWith(chatTaskChannel, { taskId: runId });
    expect(send).toHaveBeenCalledTimes(1);
    const [assignment, options] = send.mock.calls[0] ?? [];
    expect(assignment).toContain(job.decision.checkPlan.firstComparison);
    expect(options).toMatchObject({
      auth: {
        authenticator: "personal-review-worker",
        principalId: scope.userId,
      },
    });
    const hasSource = read === "opened" || read === "legacy";
    const [finishedJob, result] =
      vi.mocked(finishPersonalReviewResearch).mock.calls[0] ?? [];
    expect(finishedJob).toEqual(job);
    expect(result).toMatchObject({
      method: "public_research",
      status: "completed",
      summary,
      limitation,
      baseline: { ...origin, answerExcerpt },
      steps: hasSource
        ? [
            {
              tool: "public_source_read",
              source: { url },
              excerpts: read === "opened" ? displayedPassages : [passage],
            },
          ]
        : [],
    });
    expect(failPersonalReviewResearch).not.toHaveBeenCalled();
  }
);
