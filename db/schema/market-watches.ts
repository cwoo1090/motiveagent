import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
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
  MarketWatchObservation,
  MarketWatchRule,
  MarketWatchState,
} from "@shared/market-data/watch";
import { agentSessions } from "./sessions";
import { workspaceMemberships } from "./workspaces";

const instant = (name: string) =>
  timestamp(name, { mode: "date", precision: 3, withTimezone: true });

export const marketWatches = pgTable(
  "market_watches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    namespace: text("namespace").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    channel: text("channel", { enum: ["web", "telegram"] }).notNull(),
    topicId: bigint("topic_id", { mode: "number" }).notNull().default(0),
    anchorId: text("anchor_id").notNull(),
    requestKey: text("request_key").notNull(),
    language: text("language", { enum: ["ko", "en"] }).notNull(),
    timeZone: text("time_zone").notNull().default("Asia/Seoul"),
    alertContext: text("alert_context"),
    mode: text("mode", { enum: ["once", "each_change"] }).notNull(),
    rule: jsonb("rule").$type<MarketWatchRule>().notNull(),
    state: jsonb("state").$type<MarketWatchState>().notNull().default({}),
    status: text("status", {
      enum: [
        "validating",
        "validation_failed",
        "active",
        "paused",
        "completed",
        "cancelled",
      ],
    })
      .notNull()
      .default("active"),
    validationAttempts: integer("validation_attempts").notNull().default(0),
    validationError: text("validation_error"),
    armedAt: instant("armed_at").notNull(),
    nextCheckAt: instant("next_check_at").notNull(),
    lastCheckAt: instant("last_check_at"),
    lastCheck: text("last_check", {
      enum: ["observed", "market_closed", "unavailable"],
    }),
    lease: uuid("lease"),
    leaseUntil: instant("lease_until"),
    revision: integer("revision").notNull().default(0),
  },
  (t) => [
    foreignKey({
      name: "market_watches_owner_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    unique("market_watches_request").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.requestKey
    ),
    index("market_watches_due")
      .on(t.namespace, t.nextCheckAt)
      .where(sql`${t.status} IN ('active', 'validating')`),
    index("market_watches_owner").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.sessionId
    ),
    check(
      "market_watches_channel",
      sql`(${t.channel} = 'web' and ${t.topicId} = 0) or (${t.channel} = 'telegram' and ${t.topicId} >= 0)`
    ),
  ]
);

export const marketWatchAlerts = pgTable(
  "market_watch_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    watchId: uuid("watch_id")
      .notNull()
      .references(() => marketWatches.id, { onDelete: "cascade" }),
    key: text("event_key").notNull(),
    text: text("text").notNull(),
    // Retained for alerts persisted before direct delivery of the verified text.
    needsVoice: boolean("needs_voice").notNull().default(false),
    evidence: jsonb("evidence").$type<MarketWatchObservation>().notNull(),
    createdAt: instant("created_at").notNull(),
    delivery: text("delivery", {
      enum: ["pending", "sent", "suppressed", "uncertain"],
    }).notNull(),
    sendAt: instant("send_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    unique("market_watch_alert_event").on(t.watchId, t.key),
    index("market_watch_alert_pending")
      .on(t.sendAt)
      .where(sql`${t.delivery} = 'pending'`),
  ]
);
