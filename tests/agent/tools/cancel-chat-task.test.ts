import { beforeEach, expect, it, vi } from "vitest";
import { cancelChatTaskTool } from "@agent/lib/cancel-chat-task";
import { cancelChatTask } from "@db/services/chat-tasks";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("@db/services/chat-tasks", () => ({
  cancelChatTask: vi.fn<typeof cancelChatTask>(),
}));
vi.mock("@shared/environment/internal-agent-request", () => ({
  stopChatTaskWorker: vi.fn<typeof stopChatTaskWorker>(),
}));

const taskId = "00000000-0000-4000-8000-000000000001";
const caller = {
  attributes: { workspaceId: "workspace-a" },
  authenticator: "authjs",
  principalId: "user-a",
  principalType: "user",
} as const;
const context = toolContextFor({
  auth: { current: caller, initiator: caller },
  sessionId: "chat-a",
});

beforeEach(() => vi.resetAllMocks());

it("sends the stop signal only for the task in the caller's own chat", async () => {
  vi.mocked(cancelChatTask).mockResolvedValue(undefined);
  expect(await cancelChatTaskTool.execute({ taskId }, context)).toEqual({
    status: "not_running",
  });
  expect(cancelChatTask).toHaveBeenCalledExactlyOnceWith(
    { workspaceId: "workspace-a", userId: "user-a" },
    taskId,
    "chat-a"
  );
  expect(stopChatTaskWorker).not.toHaveBeenCalled();
});

it("retries an unacknowledged stop before confirming cancellation", async () => {
  vi.mocked(cancelChatTask).mockResolvedValue(taskId);
  vi.mocked(stopChatTaskWorker).mockRejectedValueOnce(new Error("Unavailable"));
  await expect(cancelChatTaskTool.execute({ taskId }, context)).rejects.toThrow(
    "Unavailable"
  );
  expect(await cancelChatTaskTool.execute({ taskId }, context)).toEqual({
    status: "cancelled",
    taskId,
  });
  expect(stopChatTaskWorker).toHaveBeenCalledTimes(2);
  expect(stopChatTaskWorker).toHaveBeenLastCalledWith(taskId);
});
