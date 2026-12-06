import { decidePersonalReview } from "@agent/lib/personal-review";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import {
  claimPersonalReview,
  failPersonalReview,
  finishPersonalReview,
  preparePersonalReview,
} from "@db/services/personal-reviews";
import { env } from "@shared/environment";

export async function runPersonalReviews() {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return;
  const job = await claimPersonalReview(runtimePersonalNoteNamespace());
  if (!job) return;
  try {
    const now = new Date();
    const prepared = await preparePersonalReview(job, now);
    const decision = prepared.context
      ? await decidePersonalReview({
          scope: job.scope,
          context: prepared.context,
          now,
          abortSignal: AbortSignal.timeout(90_000),
        })
      : null;
    await finishPersonalReview(job, prepared, decision);
  } catch {
    console.warn("[personal-review] background decision failed");
    await failPersonalReview(job);
  }
}
