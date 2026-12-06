import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { decideReviewContact } from "@agent/lib/review-contact";
import {
  claimPersonalReviewContact,
  failPersonalReviewContact,
  finishPersonalReviewContact,
} from "@db/services/personal-review-contact";
import { env } from "@shared/environment";

export async function runPersonalReviewContact() {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return;
  const job = await claimPersonalReviewContact(runtimePersonalNoteNamespace());
  if (!job) return;
  try {
    const decision = await decideReviewContact({
      scope: job.scope,
      turn: job.turn,
      context: job.context,
      researchResult: job.researchResult,
      researchFinishedAt: job.researchFinishedAt,
      now: new Date(),
      abortSignal: AbortSignal.timeout(90_000),
    });
    await finishPersonalReviewContact(job, decision);
  } catch {
    console.warn("[personal-review] private contact assessment failed");
    await failPersonalReviewContact(job);
  }
}
