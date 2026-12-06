import { deliverPendingTelegramFinding } from "@agent/lib/telegram-findings";
import { defineSchedule } from "eve/schedules";
import { runPersonalReviews } from "@agent/lib/process-personal-reviews";
import { runPersonalReviewResearch } from "@agent/lib/process-personal-review-research";
import { runPersonalReviewContact } from "@agent/lib/process-personal-review-contact";
import { runChartWatchDiscovery } from "@agent/lib/chart-followup/discovery";
import { runChartCloseWatches } from "@agent/lib/chart-followup/process";

export default defineSchedule({
  cron: "* * * * *",
  run({ waitUntil }) {
    waitUntil(runPersonalReviews());
    waitUntil(runPersonalReviewResearch());
    waitUntil(runPersonalReviewContact());
    waitUntil(runChartWatchDiscovery());
    waitUntil(runChartCloseWatches());
    waitUntil(deliverPendingTelegramFinding());
  },
});
