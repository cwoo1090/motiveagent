import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { processPersonalMemoryCapture } from "@agent/lib/process-personal-memory";
import { distillPersonalMemory } from "@agent/lib/distill-personal-memory";
import {
  claimPersonalMemoryCapture,
  completePersonalMemoryCapture,
  failPersonalMemoryCapture,
  materializeCompletedResearchCaptures,
} from "@db/services/personal-memory-captures";
import { getPriorMemoryTurns } from "@db/services/personal-transcript-reviews";

vi.mock("@agent/lib/distill-personal-memory", () => ({
  distillPersonalMemory: vi.fn<typeof distillPersonalMemory>(),
}));
vi.mock("@db/services/personal-memory-captures", () => ({
  claimPersonalMemoryCapture: vi.fn<typeof claimPersonalMemoryCapture>(),
  completePersonalMemoryCapture: vi.fn<typeof completePersonalMemoryCapture>(),
  failPersonalMemoryCapture: vi.fn<typeof failPersonalMemoryCapture>(),
  materializeCompletedResearchCaptures:
    vi.fn<typeof materializeCompletedResearchCaptures>(),
}));
vi.mock("@db/services/personal-transcript-reviews", () => ({
  getPriorMemoryTurns: vi.fn<typeof getPriorMemoryTurns>(),
}));

const target = {
  scope: { workspaceId: "workspace", userId: "user" },
  scopeKey: "notes",
  sessionId: "s",
  turnId: "t",
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("leaves a blocked or already claimed capture alone instead of claiming another job", async () => {
  vi.mocked(claimPersonalMemoryCapture).mockResolvedValueOnce(null);
  await processPersonalMemoryCapture(target);
  expect(claimPersonalMemoryCapture).toHaveBeenCalledExactlyOnceWith(
    undefined,
    target
  );
  expect(materializeCompletedResearchCaptures).not.toHaveBeenCalled();
  expect(distillPersonalMemory).not.toHaveBeenCalled();
});

it("hands a model failure back to the retry policy on this lease", async () => {
  const job = {
    ...target,
    id: "capture",
    leaseToken: randomUUID(),
    research: null,
    sources: [
      {
        kind: "user_message" as const,
        sessionId: target.sessionId,
        sourceId: "message:d",
        observedAt: "2026-11-30T08:05:00Z",
        text: "A question.",
      },
    ],
  };
  vi.mocked(claimPersonalMemoryCapture).mockResolvedValueOnce(job);
  vi.mocked(getPriorMemoryTurns).mockResolvedValueOnce([]);
  vi.mocked(distillPersonalMemory).mockRejectedValueOnce(
    new Error("provider unavailable")
  );
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await expect(processPersonalMemoryCapture(target)).resolves.toBeUndefined();
  expect(distillPersonalMemory).toHaveBeenCalledOnce();
  expect(completePersonalMemoryCapture).not.toHaveBeenCalled();
  expect(failPersonalMemoryCapture).toHaveBeenCalledExactlyOnceWith(job);
});
