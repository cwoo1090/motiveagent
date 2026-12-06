import { index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

export const telegramDeliveries = pgTable(
  "telegram_deliveries",
  {
    chatId: text("chat_id").notNull(),
    deliveryId: text("delivery_id").notNull(),
    messageId: text("message_id"),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.deliveryId] }),
    index("telegram_deliveries_message_idx").on(table.chatId, table.messageId),
  ]
);
