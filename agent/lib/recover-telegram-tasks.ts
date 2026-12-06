import type { ScheduleToFn } from "eve/schedules";
import {
  listPendingTelegramTaskDeliveries,
  listPendingTelegramTaskDispatches,
} from "@db/services/telegram-task-delivery";
import {
  deliverTelegramTaskAcknowledgement,
  deliverTelegramTaskResult,
} from "./telegram-task-delivery";
import { admitTelegramResearchTask } from "./chat-task-dispatch";

export async function recoverTelegramTasks(to: ScheduleToFn) {
  // Recovery may observe a pending ACK and unbound worker for the same task.
  // Neither queue needs to wait for the other's physical network operations.
  const [deliveries, workers] = await Promise.allSettled([
    listPendingTelegramTaskDeliveries().then((rows) =>
      Promise.allSettled(
        rows.map(({ phase, scope, taskId, revision }) =>
          phase === "ack"
            ? deliverTelegramTaskAcknowledgement(scope, taskId, revision)
            : deliverTelegramTaskResult(scope, taskId, revision)
        )
      )
    ),
    listPendingTelegramTaskDispatches().then((rows) =>
      Promise.allSettled(
        rows.map(({ scope, taskId, revision }) =>
          admitTelegramResearchTask(to, scope, taskId, revision)
        )
      )
    ),
  ]);
  if (
    [deliveries, workers].some(
      (batch) =>
        batch.status === "rejected" ||
        batch.value.some((entry) => entry.status === "rejected")
    )
  ) {
    throw new Error("A Telegram research recovery operation did not complete.");
  }
}
