import { defineSchedule } from "eve/schedules";
import { runDartFilingResearch } from "@agent/lib/filings/process";

export default defineSchedule({
  cron: "*/10 * * * *",
  run({ waitUntil }) {
    waitUntil(runDartFilingResearch());
  },
});
