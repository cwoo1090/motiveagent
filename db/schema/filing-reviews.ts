import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  unique,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  DartSupplyDisclosure,
  DartSupplyFiling,
} from "@shared/personal-memory/filings";
import { personalNotes } from "./personal-notes";
import { workspaceMemberships } from "./workspaces";

const instant = (name: string) =>
  timestamp(name, { mode: "date", withTimezone: true, precision: 3 });

export const dartFeedCheckpoint = pgTable("dart_feed_checkpoint", {
  namespace: text("namespace").primaryKey(),
  startedAt: instant("started_at").notNull(),
});

export const filingMemoryScopes = pgTable(
  "filing_memory_scopes",
  {
    namespace: text("namespace").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    enrolledAt: instant("enrolled_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "filing_memory_scopes_pk",
      columns: [t.namespace, t.workspaceId, t.userId, t.scopeKey],
    }),
    unique("filing_scope_deployment").on(t.workspaceId, t.userId, t.scopeKey),
    foreignKey({
      name: "filing_scope_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
  ]
);

export const dartFilings = pgTable(
  "dart_filings",
  {
    namespace: text("namespace").notNull(),
    receiptId: text("receipt_id").notNull(),
    header: jsonb("header").$type<DartSupplyFiling>().notNull(),
    publishedAt: instant("published_at").notNull(),
    observedAt: instant("observed_at"),
    document: jsonb("document").$type<DartSupplyDisclosure>(),
    digest: text("digest"),
    state: text("state", {
      enum: ["baseline", "pending", "matching", "matched", "skipped", "failed"],
    }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    availableAt: instant("available_at").notNull(),
    leaseToken: uuid("lease_token"),
    noteCursor: jsonb("note_cursor").$type<{
      workspaceId: string;
      userId: string;
      scopeKey: string;
      id: string;
    }>(),
  },
  (t) => [
    primaryKey({
      name: "dart_filings_pk",
      columns: [t.namespace, t.receiptId],
    }),
    index("dart_filings_due_idx")
      .on(t.namespace, t.availableAt, t.receiptId)
      .where(sql`${t.state} = 'pending'`),
    index("dart_filings_matching_idx")
      .on(t.namespace, t.publishedAt, t.receiptId)
      .where(sql`${t.state} = 'matching'`),
  ]
);

export const filingReviews = pgTable(
  "filing_reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    namespace: text("namespace").notNull(),
    receiptId: text("receipt_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    noteId: uuid("note_id").notNull(),
    noteRevision: integer("note_revision").notNull(),
    basisRevision: integer("basis_revision").notNull(),
    basisUpdatedAt: instant("basis_updated_at").notNull(),
    contactOutcome: text("contact_outcome", {
      enum: ["published", "held", "duplicate"],
    }),
    publishedAt: instant("published_at").notNull(),
    digest: text("digest").notNull(),
    state: text("state", {
      enum: ["pending", "applied", "skipped", "stale", "failed"],
    })
      .default("pending")
      .notNull(),
    attempts: integer("attempts").default(0).notNull(),
    availableAt: instant("available_at").notNull(),
    leaseToken: uuid("lease_token"),
  },
  (t) => [
    foreignKey({
      name: "filing_review_document_fk",
      columns: [t.namespace, t.receiptId],
      foreignColumns: [dartFilings.namespace, dartFilings.receiptId],
    }).onDelete("cascade"),
    foreignKey({
      name: "filing_review_scope_fk",
      columns: [t.namespace, t.workspaceId, t.userId, t.scopeKey],
      foreignColumns: [
        filingMemoryScopes.namespace,
        filingMemoryScopes.workspaceId,
        filingMemoryScopes.userId,
        filingMemoryScopes.scopeKey,
      ],
    }).onDelete("cascade"),
    unique("filing_reviews_origin").on(
      t.namespace,
      t.receiptId,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.noteId
    ),
    foreignKey({
      name: "filing_reviews_note_fk",
      columns: [t.workspaceId, t.userId, t.scopeKey, t.noteId],
      foreignColumns: [
        personalNotes.workspaceId,
        personalNotes.userId,
        personalNotes.scopeKey,
        personalNotes.id,
      ],
    }).onDelete("cascade"),
    index("filing_reviews_note_pending_idx")
      .on(
        t.namespace,
        t.workspaceId,
        t.userId,
        t.scopeKey,
        t.noteId,
        t.publishedAt,
        t.receiptId
      )
      .where(sql`${t.state} = 'pending'`),
    index("filing_reviews_due_idx")
      .on(t.namespace, t.availableAt, t.receiptId)
      .where(sql`${t.state} = 'pending'`),
  ]
);
