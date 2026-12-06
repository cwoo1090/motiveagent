import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { agentSessions } from "./sessions";

export const telegramMessageAnchors = pgTable(
  "telegram_message_anchors",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    topicId: bigint("topic_id", { mode: "number" }).notNull(),
    conversationStart: bigint("conversation_start", {
      mode: "number",
    }).notNull(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    chartId: uuid("chart_id"),
    findingId: text("finding_id"),
    taskId: uuid("task_id"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.userId,
        table.topicId,
        table.messageId,
      ],
    }),
    index("telegram_anchors_session_idx").on(table.sessionId, table.messageId),
    check(
      "telegram_anchors_ids_check",
      sql`${table.topicId} >= 0 and ${table.conversationStart} >= 0 and ${table.messageId} > 0`
    ),
  ]
);
