import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { comparisonImages } from "./comparison-images";
import { chatTasks } from "./chat-tasks";

export const telegramComparisonPhotos = pgTable(
  "telegram_comparison_photos",
  {
    imageId: uuid("image_id")
      .primaryKey()
      .references(() => comparisonImages.id, { onDelete: "cascade" }),
    topicId: bigint("topic_id", { mode: "number" }).notNull(),
    conversationStart: bigint("conversation_start", { mode: "number" }),
    replyMessageId: bigint("reply_message_id", { mode: "number" }).notNull(),
    taskId: uuid("task_id").references(() => chatTasks.id, {
      onDelete: "cascade",
    }),
    revision: integer("revision"),
    state: text("state", {
      enum: ["pending", "sending", "sent", "suppressed", "uncertain"],
    })
      .default("pending")
      .notNull(),
    availableAt: timestamp("available_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("telegram_comparison_photos_due")
      .on(t.availableAt)
      .where(sql`${t.state}='pending'`),
    check(
      "telegram_comparison_photo_route",
      sql`${t.topicId}>=0 and ${t.replyMessageId}>0 and (${t.taskId} is null)=(${t.revision} is null)`
    ),
  ]
);
