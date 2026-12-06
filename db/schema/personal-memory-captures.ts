import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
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
import type { MemorySkipReason } from "@shared/personal-memory/skip-reason";
import type {
  ChatTaskMemoryHandoff,
  SessionNoteSource,
} from "@shared/personal-memory/schema";
import { workspaceMemberships } from "./workspaces";

const ownerColumns = () => ({
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  scopeKey: text("scope_key").notNull(),
});

const instant = (name: string) =>
  timestamp(name, { mode: "date", withTimezone: true, precision: 3 });

// A foreground change fences old source evidence even when the originating
// session finishes later and its capture has not reached the queue yet.
export const personalMemoryWatermarks = pgTable(
  "personal_memory_watermarks",
  {
    ...ownerColumns(),
    explicitThrough: instant("explicit_through"),
    processedThrough: instant("processed_through"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.scopeKey] }),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
      name: "memory_watermark_member_fk",
    }).onDelete("cascade"),
  ]
);

export const personalMemoryCaptures = pgTable(
  "personal_memory_captures",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...ownerColumns(),
    ordinal: bigserial("ordinal", { mode: "number" }).notNull(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    turnSequence: integer("turn_sequence").notNull(),
    observedAt: instant("observed_at").notNull(),
    // Old scrubbed batches predate this boundary. Exclude those when a later
    // explicit cutoff makes their earliest statement uncertain.
    firstUserObservedAt: instant("first_user_observed_at"),
    archiveCheckAt: instant("archive_check_at").defaultNow(),
    sources: jsonb("sources").$type<SessionNoteSource[]>(),
    // Some directed replies may only edit the finding they quote. Keep this
    // boundary after the temporary sources are erased.
    transcriptRestricted: boolean("transcript_restricted")
      .notNull()
      .default(false),
    // The frozen note revisions a completed research task is allowed to update.
    research: jsonb("research").$type<{
      taskId: string;
      taskRevision: number;
      notes: NonNullable<ChatTaskMemoryHandoff["selection"]>["notes"];
    }>(),
    disposition: text("disposition", {
      enum: ["pending", "applied", "skipped", "superseded", "failed"],
    })
      .default("pending")
      .notNull(),
    // Existing terminal rows predate reason capture. They remain unknown.
    skipReason: text("skip_reason").$type<MemorySkipReason>(),
    attempts: integer("attempts").default(0).notNull(),
    availableAt: instant("available_at").notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
  },
  (t) => [
    check(
      "memory_capture_skip_reason_disposition",
      sql`${t.skipReason} is null or ${t.disposition} = 'skipped'`
    ),
    unique("memory_capture_origin").on(
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.sessionId,
      t.turnId
    ),
    index("memory_capture_transcript_window")
      .on(t.workspaceId, t.userId, t.scopeKey, t.sessionId, t.ordinal)
      .where(
        sql`${t.research} is null and not ${t.transcriptRestricted} and ${t.attempts} > 0 and ${t.disposition} in ('applied', 'skipped')`
      ),
    index("memory_capture_archive_due")
      .on(t.archiveCheckAt, t.ordinal)
      .where(sql`${t.archiveCheckAt} is not null and ${t.research} is null`),
    index("memory_capture_due")
      .on(t.availableAt, t.ordinal)
      .where(sql`${t.disposition} = 'pending'`),
    index("memory_capture_member_pending")
      .on(t.workspaceId, t.userId, t.scopeKey, t.observedAt, t.ordinal)
      .where(sql`${t.disposition} = 'pending'`),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
      name: "memory_capture_member_fk",
    }).onDelete("cascade"),
  ]
);
