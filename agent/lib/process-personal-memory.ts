import { distillPersonalMemory } from "@agent/lib/distill-personal-memory";
import { readMemoryTranscript } from "@agent/lib/personal-memory-transcript";
import { reportMemorySkip } from "@agent/lib/report-memory-skip";
import { getPriorMemoryTurns } from "@db/services/personal-transcript-reviews";
import {
  claimPersonalMemoryCapture,
  completePersonalMemoryCapture,
  failPersonalMemoryCapture,
  materializeCompletedResearchCaptures,
  type PersonalMemoryCaptureTarget,
} from "@db/services/personal-memory-captures";

// A competing delivery or recovery run may already own the lease.
async function processClaimedCapture(
  job: Awaited<ReturnType<typeof claimPersonalMemoryCapture>>
) {
  if (!job) return;
  try {
    const abortSignal = AbortSignal.timeout(45_000);
    const scopedTurn =
      !job.research &&
      !job.sources.some((s) => s.kind === "user_message" && s.findingReply);
    const prior = scopedTurn
      ? await getPriorMemoryTurns(
          job.scope,
          job.scopeKey,
          job.sessionId,
          job.turnId
        )
      : [];
    const transcript = prior.length
      ? await readMemoryTranscript(
          job.scope,
          job.sessionId,
          prior,
          abortSignal
        ).catch(() => {
          abortSignal.throwIfAborted();
          // The capture still owns verified evidence for the current turn
          // if older Eve events have expired or are temporarily unavailable.
          console.warn("[personal-memory] earlier conversation unavailable", {
            captureId: job.id,
          });
          return [];
        })
      : [];
    const change = await distillPersonalMemory({
      scope: job.scope,
      scopeKey: job.scopeKey,
      sources: job.sources,
      researchNotes: job.research?.notes,
      transcript,
      abortSignal,
    });
    const receipt = await completePersonalMemoryCapture(
      job,
      change,
      transcript
    );
    reportMemorySkip(receipt);
  } catch {
    // Never log a provider response, source excerpt or investment preference.
    console.warn("[personal-memory] capture processing failed", {
      captureId: job.id,
    });
    await failPersonalMemoryCapture(job);
  }
}

export async function processPersonalMemoryCapture(
  target: PersonalMemoryCaptureTarget
) {
  const job = await claimPersonalMemoryCapture(undefined, target);
  await processClaimedCapture(job);
}

export async function drainPersonalMemoryCaptures() {
  await materializeCompletedResearchCaptures();
  // A claim error must not end recovery while a sibling is still
  // committing its result.
  const next = () => claimPersonalMemoryCapture().then(processClaimedCapture);
  const batch = await Promise.allSettled([next(), next()]);
  for (const result of batch) {
    if (result.status === "rejected") throw result.reason;
  }
}
