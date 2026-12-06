import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { ComparisonScope } from "@shared/chat/message-delivery";
import { chatTasks } from "./chat-tasks";

export const telegramTaskDeliveries = pgTable(
  "telegram_task_deliveries",
  {
    taskId: uuid("task_id")
      .primaryKey()
      .references(() => chatTasks.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    chatId: text("chat_id").notNull(),
    topicId: bigint("topic_id", { mode: "number" }).notNull(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    conversationStart: bigint("conversation_start", { mode: "number" }),
    acknowledgement: text("acknowledgement").notNull(),
    dispatch: jsonb("dispatch")
      .$type<{
        prompt: string;
        comparisonScope?: ComparisonScope | "inherit" | "none";
        calculationOnly: boolean;
        steer?: boolean;
        revisedAt?: string;
      }>()
      .notNull(),
    phase: text("phase", { enum: ["ack", "result"] })
      .default("ack")
      .notNull(),
    state: text("state", {
      enum: ["pending", "sending", "confirmed", "uncertain", "suppressed"],
    })
      .default("pending")
      .notNull(),
    claimId: uuid("claim_id"),
    parts: text("parts").array(),
    ackMessageIds: bigint("ack_message_ids", { mode: "number" })
      .array()
      .default(sql`'{}'::bigint[]`)
      .notNull(),
    resultMessageIds: bigint("result_message_ids", { mode: "number" })
      .array()
      .default(sql`'{}'::bigint[]`)
      .notNull(),
    availableAt: timestamp("available_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (d) => [
    index("telegram_task_delivery_due")
      .on(d.availableAt, d.taskId)
      .where(sql`${d.state} = 'pending'`),
    check(
      "telegram_task_destination_check",
      sql`${d.chatId} ~ '^[1-9][0-9]{0,15}$' AND ${d.topicId} >= 0 AND ${d.messageId} > 0 AND (${d.conversationStart} IS NULL OR (${d.conversationStart} > 0 AND ${d.conversationStart} < ${d.messageId}))`
    ),
    check(
      "telegram_task_phase_check",
      sql`${d.phase} IN ('ack','result') AND (${d.phase} = 'ack' OR cardinality(${d.ackMessageIds}) > 0) AND (${d.state} <> 'confirmed' OR (${d.phase} = 'result' AND cardinality(${d.resultMessageIds}) > 0))`
    ),
    check(
      "telegram_task_delivery_claim_check",
      sql`${d.state} IN ('pending','sending','confirmed','uncertain','suppressed') AND (${d.state} = 'sending') = (${d.claimId} IS NOT NULL)`
    ),
  ]
);

export type TelegramTaskRoute = Pick<
  typeof telegramTaskDeliveries.$inferSelect,
  | "chatId"
  | "topicId"
  | "messageId"
  | "conversationStart"
  | "acknowledgement"
  | "dispatch"
>;
