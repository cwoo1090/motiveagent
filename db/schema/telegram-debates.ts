import {
  bigint,
  boolean,
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { workspaceMemberships } from "./workspaces";

export const telegramDebates = pgTable(
  "telegram_debates",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    topicId: bigint("topic_id", { mode: "number" }).notNull(),
    conversationStart: bigint("conversation_start", {
      mode: "number",
    }).notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    selection: text("selection").notNull(),
    subject: text("subject").notNull(),
    round: integer("round").notNull().default(0),
    draftRevision: bigint("draft_revision", { mode: "number" }),
    callId: text("call_id"),
    spoken: text("spoken").array().notNull().default([]),
    remaining: text("remaining").array().notNull().default([]),
    ending: boolean("ending").notNull().default(false),
    closed: boolean("closed").notNull().default(false),
  },
  (t) => [
    primaryKey({
      columns: [t.workspaceId, t.userId, t.topicId, t.conversationStart],
    }),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
      name: "telegram_debates_membership_fk",
    }).onDelete("cascade"),
  ]
);
