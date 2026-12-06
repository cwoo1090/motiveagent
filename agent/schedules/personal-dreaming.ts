import { defineSchedule } from "eve/schedules";
import { runPersonalDreaming } from "@agent/lib/process-personal-dreams";
import { drainPersonalMemoryCaptures } from "@agent/lib/process-personal-memory";

export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    // Delivered turns start their own capture immediately. Rescue durable
    // work left behind by a failure, a competing lease or a process restart.
    waitUntil(drainPersonalMemoryCaptures());
    waitUntil(runPersonalDreaming());
  },
});
