import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { ChatTaskMemoryHandoff } from "@shared/personal-memory/schema";
import { comparisonImages } from "./comparison-images";
import { priceCharts } from "./price-charts";
import { agentSessions } from "./sessions";

export const chatTasks = pgTable(
  "chat_tasks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    chatSessionId: text("chat_session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    originMessageId: text("origin_message_id").notNull(),
    groupOriginMessageId: text("group_origin_message_id"),
    taskKey: text("task_key").notNull().default("primary"),
    originText: text("origin_text").notNull(),
    memoryHandoff: jsonb("memory_handoff").$type<ChatTaskMemoryHandoff>(),
    title: text("title").notNull(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    revision: integer("revision").notNull(),
    workerSessionId: text("worker_session_id"),
    status: text("status", {
      enum: ["running", "completed", "failed", "cancelled"],
    })
      .default("running")
      .notNull(),
    result: text("result"),
    chartId: uuid("chart_id").references(() => priceCharts.id, {
      onDelete: "set null",
    }),
    comparisonImageId: uuid("comparison_image_id").references(
      () => comparisonImages.id,
      { onDelete: "set null" }
    ),
    followUp: text("follow_up"),
    createdAt: timestamp("created_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    finishedAt: timestamp("finished_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    }),
  },
  (table) => [
    unique("chat_tasks_origin_key").on(
      table.chatSessionId,
      table.originMessageId
    ),
    index("chat_tasks_chat_idx").on(
      table.workspaceId,
      table.chatSessionId,
      table.createdAt
    ),
    index("chat_tasks_pending_memory_idx")
      .on(table.finishedAt, table.id)
      .where(
        sql`${table.status} = 'completed' and ${table.memoryHandoff} is not null`
      ),
    check(
      "chat_tasks_status_check",
      sql`${table.status} in ('running', 'completed', 'failed', 'cancelled')`
    ),
    check(
      "chat_tasks_finished_at_check",
      sql`(${table.status} = 'running') = (${table.finishedAt} is null)`
    ),
  ]
);
