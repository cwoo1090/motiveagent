import {
  foreignKey,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { JsonValue } from "eve/events";
import type { z } from "zod";
import type { backtestView } from "@shared/backtest/result";
import { workspaceMemberships } from "./workspaces";

export const backtests = pgTable(
  "backtests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    callId: text("call_id").notNull(),
    input: jsonb("input").$type<JsonValue>().notNull(),
    result: jsonb("result").$type<z.output<typeof backtestView>>().notNull(),
    createdAt: timestamp("created_at", { precision: 3, withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "backtests_membership_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    unique("backtests_call_key").on(
      table.workspaceId,
      table.userId,
      table.sessionId,
      table.callId
    ),
  ]
);
