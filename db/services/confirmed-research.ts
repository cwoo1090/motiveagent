import { and, eq, exists, notLike, or } from "drizzle-orm";
import { chatTasks, db, telegramTaskDeliveries } from "@db";

// The WebChat task row is itself visible in the UI. Telegram needs a receipt
// for delivery of the final result of this exact revision to its private chat.
export function confirmedChatTaskResult() {
  return or(
    notLike(chatTasks.createdByUserId, "telegram:%"),
    exists(
      db
        .select({ id: telegramTaskDeliveries.taskId })
        .from(telegramTaskDeliveries)
        .where(
          and(
            eq(telegramTaskDeliveries.taskId, chatTasks.id),
            eq(telegramTaskDeliveries.revision, chatTasks.revision),
            eq(telegramTaskDeliveries.phase, "result"),
            eq(telegramTaskDeliveries.state, "confirmed")
          )
        )
    )
  );
}
