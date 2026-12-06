import { setTimeout } from "node:timers/promises";
import { runDartFilingResearch } from "@agent/lib/filings/process";
import { runPersonalReviews } from "@agent/lib/process-personal-reviews";
import { runPersonalReviewResearch } from "@agent/lib/process-personal-review-research";
import { runPersonalReviewContact } from "@agent/lib/process-personal-review-contact";
import { runChartWatchDiscovery } from "@agent/lib/chart-followup/discovery";
import { runChartCloseWatches } from "@agent/lib/chart-followup/process";
import { env } from "@shared/environment";
import { postInternalAgentRoute } from "@shared/environment/internal-agent-request";

// Session streams are available inside the Eve host. Its development dispatch
// waits for the schedule's waitUntil work before the next poll can begin.
async function dispatchMemoryMaintenance() {
  const response = await postInternalAgentRoute(
    "/eve/v1/dev/schedules/personal-dreaming",
    {}
  );
  if (!response.ok)
    throw new Error(
      `Eve memory maintenance returned HTTP ${String(response.status)}`
    );
  await response.arrayBuffer();
}

// Eve dev does not run authored schedules. Each independent loop finishes
// its own batch before polling again; DART network I/O never holds up notes.
async function poll(name: string, delayMs: number, run: () => Promise<void>) {
  for (;;) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Serialize each queue's own development ticks.
      await run();
    } catch {
      console.warn(`[${name}] development queue currently unavailable`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Back off between batches, including after a transient failure.
    await setTimeout(delayMs);
  }
}

await Promise.all([
  // The same development tick recovers unfinished captures even if dreaming
  // itself is disabled. Fresh turns are handled by the post-delivery hook.
  poll("personal-memory-maintenance", 60_000, dispatchMemoryMaintenance),
  ...(env.MOTIVE_PROACTIVE_REVIEW === "1"
    ? [
        poll("personal-review", 60_000, runPersonalReviews),
        poll("personal-review-research", 60_000, runPersonalReviewResearch),
        poll("personal-review-contact", 60_000, runPersonalReviewContact),
        poll("chart-close-discovery", 60_000, runChartWatchDiscovery),
        poll("chart-close", 60_000, runChartCloseWatches),
      ]
    : []),
  ...(env.MOTIVE_DART_RESEARCH === "1"
    ? [poll("dart-filings", 10 * 60_000, runDartFilingResearch)]
    : []),
]);
