import { beforeEach, expect, it, vi } from "vitest";
import type { ScheduleToFn } from "eve/schedules";
import memorySchedule from "@agent/schedules/personal-dreaming";
import { reviewPersonalDream } from "@agent/lib/personal-dream";
import { drainPersonalMemoryCaptures } from "@agent/lib/process-personal-memory";
import { runPersonalDreaming } from "@agent/lib/process-personal-dreams";
import { claimPersonalDream } from "@db/services/personal-dreams";
import {
  claimConversationArchiveBatch,
  claimPersonalTranscriptReview,
} from "@db/services/personal-transcript-reviews";

const config = vi.hoisted(() => ({ MOTIVE_MEMORY_DREAMING: "1" }));
vi.mock("@shared/environment", () => ({ env: config }));
vi.mock("@db/services/personal-dreams");
vi.mock("@db/services/personal-transcript-reviews");
vi.mock("@agent/lib/personal-dream");
vi.mock("@agent/lib/process-personal-memory");
vi.mock("@agent/lib/personal-note-namespace", () => ({
  runtimePersonalNoteNamespace: () => "this-deployment",
}));

beforeEach(() => {
  vi.resetAllMocks();
  config.MOTIVE_MEMORY_DREAMING = "1";
  vi.mocked(claimPersonalDream).mockResolvedValue(null);
  vi.mocked(claimPersonalTranscriptReview).mockResolvedValue(null);
  vi.mocked(claimConversationArchiveBatch).mockResolvedValue([]);
});

it("does not claim work when the deployment suspends dreaming", async () => {
  config.MOTIVE_MEMORY_DREAMING = "0";
  await runPersonalDreaming();
  expect(claimPersonalDream).not.toHaveBeenCalled();
  expect(claimPersonalTranscriptReview).not.toHaveBeenCalled();
  expect(reviewPersonalDream).not.toHaveBeenCalled();
});

it("recovers unfinished captures on the maintenance schedule even when dreaming is disabled", async () => {
  config.MOTIVE_MEMORY_DREAMING = "0";
  const tasks: Promise<unknown>[] = [];
  memorySchedule.run({
    appAuth: {
      attributes: {},
      authenticator: "test",
      principalId: "test-app",
      principalType: "app",
    },
    to: vi.fn<ScheduleToFn>(),
    waitUntil(task) {
      tasks.push(task);
    },
  });
  await Promise.all(tasks);
  expect(drainPersonalMemoryCaptures).toHaveBeenCalledOnce();
  expect(claimPersonalTranscriptReview).not.toHaveBeenCalled();
});

it("does not call the writer when this deployment has no eligible changes", async () => {
  await runPersonalDreaming();
  expect(claimPersonalDream).toHaveBeenCalledWith("this-deployment");
  expect(claimPersonalTranscriptReview).toHaveBeenCalledWith("this-deployment");
  expect(reviewPersonalDream).not.toHaveBeenCalled();
});
