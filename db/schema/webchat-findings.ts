import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { PublicFilingSource } from "@shared/personal-memory/schema";
import { filingMemoryScopes, filingReviews } from "./filing-reviews";
import { priceCharts } from "./price-charts";
import { agentSessions } from "./sessions";
import { workspaceMemberships } from "./workspaces";

const owner = () => ({
  namespace: text("namespace").notNull(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  scopeKey: text("scope_key").notNull(),
});
const instant = (name: string) =>
  timestamp(name, { mode: "date", precision: 3, withTimezone: true }).notNull();

// Only a committed WebChat answer belongs here. These bounded rows provide the
// communication baseline even after Eve expires the underlying session stream.
export const webChatDeliveredTurns = pgTable(
  "webchat_delivered_turns",
  {
    ...owner(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    chartId: uuid("chart_id").references(() => priceCharts.id, {
      onDelete: "set null",
    }),
    chartSourceTurnId: text("chart_source_turn_id"),
    chartCheckAt: timestamp("chart_check_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    }),
    chartCheckToken: uuid("chart_check_token"),
    originMessageIds: text("origin_message_ids").array().notNull(),
    relatedNoteIds: uuid("related_note_ids").array().notNull(),
    question: text("question").notNull(),
    answers: jsonb("answers").$type<string[]>().notNull(),
    deliveredAt: instant("delivered_at"),
  },
  (t) => [
    primaryKey({
      name: "webchat_delivered_turns_pk",
      columns: [
        t.namespace,
        t.workspaceId,
        t.userId,
        t.scopeKey,
        t.sessionId,
        t.turnId,
      ],
    }),
    index("webchat_delivered_session_idx").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.sessionId,
      t.deliveredAt.desc()
    ),
    index("personal_review_discovery_order").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.deliveredAt,
      t.sessionId,
      t.turnId
    ),
    index("webchat_delivered_chart_check")
      .on(t.namespace, t.userId, t.chartCheckAt)
      .where(sql`${t.chartCheckAt} is not null`),
    index("webchat_delivered_notes_idx").using("gin", t.relatedNoteIds),
    foreignKey({
      name: "webchat_delivery_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
  ]
);

export const webChatFindings = pgTable(
  "webchat_findings",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => filingReviews.id, { onDelete: "cascade" }),
    ...owner(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    noteId: uuid("note_id").notNull(),
    noteRevision: integer("note_revision").notNull(),
    receiptId: text("receipt_id").notNull(),
    materialKey: text("material_key").notNull(),
    comparedToId: text("compared_to_id").notNull(),
    comparisonFingerprint: text("comparison_fingerprint").notNull(),
    originMessageId: text("origin_message_id").notNull(),
    originText: text("origin_text").notNull(),
    title: text("title").notNull(),
    text: text("text").notNull(),
    sourceLabel: text("source_label").notNull(),
    sources: jsonb("sources").$type<PublicFilingSource[]>().notNull(),
    createdAt: instant("created_at"),
  },
  (t) => [
    unique("webchat_finding_once_per_receipt").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.receiptId
    ),
    unique("webchat_finding_once_per_material").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.materialKey
    ),
    index("webchat_findings_thread_idx").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.sessionId,
      t.createdAt,
      t.id
    ),
    foreignKey({
      name: "webchat_finding_scope_fk",
      columns: [t.namespace, t.workspaceId, t.userId, t.scopeKey],
      foreignColumns: [
        filingMemoryScopes.namespace,
        filingMemoryScopes.workspaceId,
        filingMemoryScopes.userId,
        filingMemoryScopes.scopeKey,
      ],
    }).onDelete("cascade"),
  ]
);
