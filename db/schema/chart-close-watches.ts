import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  ChartCloseObservation,
  ChartWatchContactDecision,
} from "@shared/personal-memory/chart-followup";
import { chats } from "./chats";
import { priceCharts } from "./price-charts";
import { webChatPilotEnrollments } from "./review-publications";
import { agentSessions } from "./sessions";
import { webChatDeliveredTurns } from "./webchat-findings";
import { workspaceMemberships } from "./workspaces";

const owner = () => ({
  namespace: text("namespace").notNull(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  scopeKey: text("scope_key").notNull(),
});
const instant = (name: string) =>
  timestamp(name, { mode: "date", precision: 3, withTimezone: true });

export const chartCloseWatches = pgTable(
  "chart_close_watches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ...owner(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => priceCharts.id, { onDelete: "cascade" }),
    period: integer("period").notNull(),
    userExcerpt: text("user_excerpt").notNull(),
    answerExcerpt: text("answer_excerpt").notNull(),
    availableAt: instant("available_at").notNull(),
    leaseToken: uuid("lease_token"),
    status: text("status", {
      enum: ["pending", "running", "decided", "superseded"],
    })
      .notNull()
      .default("pending"),
    decision: jsonb("decision").$type<ChartWatchContactDecision>(),
    observation: jsonb("observation").$type<ChartCloseObservation>(),
  },
  (t) => [
    unique("chart_close_watch_origin").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.sessionId,
      t.turnId,
      t.period
    ),
    foreignKey({
      name: "chart_close_watch_receipt_fk",
      columns: [
        t.namespace,
        t.workspaceId,
        t.userId,
        t.scopeKey,
        t.sessionId,
        t.turnId,
      ],
      foreignColumns: [
        webChatDeliveredTurns.namespace,
        webChatDeliveredTurns.workspaceId,
        webChatDeliveredTurns.userId,
        webChatDeliveredTurns.scopeKey,
        webChatDeliveredTurns.sessionId,
        webChatDeliveredTurns.turnId,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "chart_close_watch_enrollment_fk",
      columns: [t.namespace, t.workspaceId, t.userId],
      foreignColumns: [
        webChatPilotEnrollments.namespace,
        webChatPilotEnrollments.workspaceId,
        webChatPilotEnrollments.userId,
      ],
    }).onDelete("cascade"),
    index("chart_close_watch_due")
      .on(t.namespace, t.availableAt)
      .where(sql`${t.status} in ('pending','running')`),
  ]
);

// Keep already delivered messages available if the investor later switches off follow-ups.
export const webChatChartPublications = pgTable(
  "webchat_chart_publications",
  {
    id: uuid("id").primaryKey(),
    ...owner(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    originTurnId: text("origin_turn_id").notNull(),
    originMessageId: text("origin_message_id").notNull(),
    originText: text("origin_text").notNull(),
    originalChartId: uuid("original_chart_id")
      .notNull()
      .references(() => priceCharts.id, { onDelete: "cascade" }),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => priceCharts.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    observation: jsonb("observation").$type<ChartCloseObservation>().notNull(),
    materialKey: text("material_key").notNull(),
    createdAt: instant("created_at").notNull(),
  },
  (t) => [
    unique("webchat_chart_material_once").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.materialKey
    ),
    index("webchat_chart_publication_thread").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.sessionId,
      t.createdAt,
      t.id
    ),
    foreignKey({
      name: "webchat_chart_publication_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "webchat_chart_publication_chat_fk",
      columns: [t.sessionId],
      foreignColumns: [chats.sessionId],
    }).onDelete("cascade"),
  ]
);
