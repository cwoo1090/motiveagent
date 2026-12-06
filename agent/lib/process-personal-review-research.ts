import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { executeReviewResearch } from "@agent/lib/review-research/execute";
import {
  claimPersonalReviewResearch,
  failPersonalReviewResearch,
  finishPersonalReviewResearch,
} from "@db/services/personal-review-research";
import { env } from "@shared/environment";

export async function runPersonalReviewResearch() {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return;
  const job = await claimPersonalReviewResearch(runtimePersonalNoteNamespace());
  if (!job) return;
  try {
    const result = await executeReviewResearch({
      decision: job.decision,
      turn: job.turn,
      asOf: job.reviewedAt,
      abortSignal: AbortSignal.timeout(90_000),
    });
    await finishPersonalReviewResearch(job, result);
  } catch {
    console.warn("[personal-review] private research failed");
    await failPersonalReviewResearch(job);
  }
}
