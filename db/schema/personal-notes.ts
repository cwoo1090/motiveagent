import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  NoteQuestionOrigin,
  PersonalNoteContent,
} from "@shared/personal-memory/schema";
import { workspaceMemberships } from "./workspaces";

export const personalNotes = pgTable(
  "personal_notes",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    id: uuid("id").notNull(),
    revision: integer("revision").notNull(),
    dreamedRevision: integer("dreamed_revision").notNull().default(0),
    dreamRetryAt: timestamp("dream_retry_at", {
      mode: "date",
      withTimezone: true,
      precision: 3,
    }),
    content: jsonb("content").$type<PersonalNoteContent>(),
    questionOrigin: jsonb("question_origin").$type<NoteQuestionOrigin>(),
    lastOperationId: text("last_operation_id").notNull(),
    updatedAt: timestamp("updated_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.scopeKey, table.id],
    }),
    foreignKey({
      name: "personal_notes_membership_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    index("personal_notes_recent_idx")
      .on(
        table.workspaceId,
        table.userId,
        table.scopeKey,
        table.updatedAt.desc(),
        table.id
      )
      .where(sql`${table.content} is not null`),
    index("personal_notes_dirty_for_dream")
      .on(
        table.workspaceId,
        table.userId,
        table.scopeKey,
        table.updatedAt,
        table.id
      )
      .where(
        sql`${table.content} is not null and ${table.dreamedRevision} < ${table.revision}`
      ),
    check("personal_notes_revision_check", sql`${table.revision} > 0`),
  ]
);

// A correction replaces the profile's one source. Keep its non-text receipt
// so another worker cannot restore the old statement by replaying that source.
export const personalProfileReceipts = pgTable(
  "personal_profile_receipts",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    sourceFingerprint: text("source_fingerprint").notNull(),
    statementFingerprint: text("statement_fingerprint").notNull(),
    noteId: uuid("note_id").notNull(),
    observedAt: timestamp("observed_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    }).notNull(),
  },
  (t) => [
    primaryKey({
      name: "profile_receipt_pk",
      columns: [t.workspaceId, t.userId, t.scopeKey, t.sourceFingerprint],
    }),
    foreignKey({
      name: "profile_receipt_note_fk",
      columns: [t.workspaceId, t.userId, t.scopeKey, t.noteId],
      foreignColumns: [
        personalNotes.workspaceId,
        personalNotes.userId,
        personalNotes.scopeKey,
        personalNotes.id,
      ],
    }).onDelete("cascade"),
    index("profile_receipt_note_time").on(
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.noteId,
      t.observedAt.desc()
    ),
    index("profile_receipt_statement").on(
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.statementFingerprint
    ),
  ]
);
