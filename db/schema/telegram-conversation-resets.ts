import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { workspaceMemberships } from "./workspaces";

export const telegramConversationResets = pgTable(
  "telegram_conversation_resets",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    topicId: bigint("topic_id", { mode: "number" }).notNull(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "telegram_conversation_resets_pk",
      columns: [
        table.workspaceId,
        table.userId,
        table.topicId,
        table.messageId,
      ],
    }),
    foreignKey({
      columns: [table.workspaceId, table.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
      name: "telegram_resets_membership_fk",
    }).onDelete("cascade"),
    check(
      "telegram_resets_ids_check",
      sql`${table.topicId} >= 0 and ${table.messageId} > 0`
    ),
  ]
);
