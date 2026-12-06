import type { ScheduleToFn } from "eve/schedules";
import { expect, it, vi } from "vitest";
import {
  listPendingTelegramTaskDeliveries,
  listPendingTelegramTaskDispatches,
} from "@db/services/telegram-task-delivery";
import { admitTelegramResearchTask } from "@agent/lib/chat-task-dispatch";
import { deliverTelegramTaskAcknowledgement } from "@agent/lib/telegram-task-delivery";
import { recoverTelegramTasks } from "@agent/lib/recover-telegram-tasks";

vi.mock(import("@db/services/telegram-task-delivery"), () => ({
  listPendingTelegramTaskDeliveries:
    vi.fn<typeof listPendingTelegramTaskDeliveries>(),
  listPendingTelegramTaskDispatches:
    vi.fn<typeof listPendingTelegramTaskDispatches>(),
}));
vi.mock(import("@agent/lib/chat-task-dispatch"), () => ({
  admitTelegramResearchTask: vi.fn<typeof admitTelegramResearchTask>(),
}));
vi.mock(import("@agent/lib/telegram-task-delivery"), () => ({
  deliverTelegramTaskAcknowledgement:
    vi.fn<typeof deliverTelegramTaskAcknowledgement>(),
}));

it("resumes a registered worker while a recovery acknowledgement is waiting for Telegram", async () => {
  const scope = { workspaceId: "workspace", userId: "telegram:123" };
  const taskId = "00000000-0000-4000-8000-000000000001";
  const revision = 3;
  vi.mocked(listPendingTelegramTaskDeliveries).mockResolvedValue([
    { scope, taskId, revision, phase: "ack" },
  ]);
  vi.mocked(listPendingTelegramTaskDispatches).mockResolvedValue([
    {
      scope,
      taskId,
      revision,
      chatSessionId: "main",
      registeredAt: new Date(),
      dispatch: { prompt: "Investigate.", calculationOnly: false },
    },
  ]);
  const admitted = Promise.withResolvers<undefined>();
  const received = Promise.withResolvers<"delivered">();
  vi.mocked(admitTelegramResearchTask).mockImplementation(async () => {
    admitted.resolve(undefined);
  });
  vi.mocked(deliverTelegramTaskAcknowledgement).mockReturnValue(
    received.promise
  );
  const to = vi.fn<ScheduleToFn>();
  const recovery = recoverTelegramTasks(to);
  try {
    await admitted.promise;
    expect(admitTelegramResearchTask).toHaveBeenCalledExactlyOnceWith(
      to,
      scope,
      taskId,
      revision
    );
    expect(deliverTelegramTaskAcknowledgement).toHaveBeenCalledExactlyOnceWith(
      scope,
      taskId,
      revision
    );
  } finally {
    received.resolve("delivered");
  }
  await recovery;
});
