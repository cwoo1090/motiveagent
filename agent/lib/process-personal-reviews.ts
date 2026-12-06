import { NoObjectGeneratedError } from "ai";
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
    let maxReceipts: number | undefined;
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- A truncated model output retries a smaller prefix under the same lease.
      const prepared = await preparePersonalReview(
        job,
        new Date(),
        maxReceipts
      );
      let decisions = null;
      if (prepared.context) {
        const abortSignal = AbortSignal.timeout(90_000);
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- No partial model output is committed.
          decisions = await decidePersonalReview({
            scope: job.scope,
            context: prepared.context,
            now,
            abortSignal,
          });
        } catch (error) {
          if (
            !NoObjectGeneratedError.isInstance(error) ||
            error.finishReason !== "length" ||
            prepared.receiptCount < 2 ||
            abortSignal.aborted
          )
            throw error;
          maxReceipts = Math.floor(prepared.receiptCount / 2);
          continue;
        }
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Commit only the prefix which was successfully reviewed.
      await finishPersonalReview(job, prepared, decisions);
      return;
    }
  } catch {
    console.warn("[personal-review] background decision failed");
    await failPersonalReview(job);
  }
}
