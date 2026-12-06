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
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { PersonalReviewDecision } from "@shared/personal-memory/review";
import type { ReviewContactDecision } from "@shared/personal-memory/review-contact";
import type { ReviewResearchResult } from "@shared/personal-memory/review-research";
import { workspaceMemberships } from "./workspaces";

const owner = () => ({
  namespace: text("namespace").notNull(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  scopeKey: text("scope_key").notNull(),
});

const instant = (name: string) =>
  timestamp(name, { mode: "date", withTimezone: true, precision: 3 });

// dueAt identifies this review even across a lease timeout or retry.
// availableAt is the earliest time a scheduler may claim it.
export const personalReviewScopes = pgTable(
  "personal_review_scopes",
  {
    ...owner(),
    lastActivityAt: instant("last_activity_at").notNull(),
    lastReviewedAt: instant("last_reviewed_at"),
    dueAt: instant("due_at").notNull(),
    availableAt: instant("available_at").notNull(),
    reason: text("reason", { enum: ["quiet", "periodic"] }).notNull(),
    leaseToken: uuid("lease_token"),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    primaryKey({
      name: "personal_review_scope_pk",
      columns: [t.namespace, t.workspaceId, t.userId, t.scopeKey],
    }),
    unique("personal_review_scope_deployment").on(
      t.workspaceId,
      t.userId,
      t.scopeKey
    ),
    foreignKey({
      name: "personal_review_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    index("personal_review_due").on(
      t.namespace,
      t.availableAt,
      t.lastActivityAt
    ),
  ]
);

export const personalReviewRuns = pgTable(
  "personal_review_runs",
  {
    ...owner(),
    id: uuid("id").primaryKey().defaultRandom(),
    reason: text("reason", { enum: ["quiet", "periodic"] }).notNull(),
    dueAt: instant("due_at").notNull(),
    reviewedAt: instant("reviewed_at").notNull(),
    decision: jsonb("decision").$type<PersonalReviewDecision>().notNull(),
    researchState: text("research_state", {
      enum: [
        "pending",
        "running",
        "completed",
        "held",
        "superseded",
        "duplicate",
      ],
    }),
    researchKey: text("research_key"),
    researchBasis: text("research_basis"),
    researchAvailableAt: instant("research_available_at"),
    researchLeaseToken: uuid("research_lease_token"),
    researchAttempts: integer("research_attempts").notNull().default(0),
    researchResult: jsonb("research_result").$type<ReviewResearchResult>(),
    researchFinishedAt: instant("research_finished_at"),
    contactState: text("contact_state", {
      enum: ["pending", "running", "decided", "superseded"],
    }),
    contactAvailableAt: instant("contact_available_at"),
    contactLeaseToken: uuid("contact_lease_token"),
    contactAttempts: integer("contact_attempts").notNull().default(0),
    contactDecidedAt: instant("contact_decided_at"),
    contactDecision: jsonb("contact_decision").$type<ReviewContactDecision>(),
    evidenceRefs: jsonb("evidence_refs")
      .$type<{
        turns: { sessionId: string; turnId: string; sourceIds: string[] }[];
        notes: { id: string; revision: number }[];
        dreams: { id: string; revision: number }[];
        deliveries: string[];
      }>()
      .notNull(),
  },
  (t) => [
    foreignKey({
      name: "personal_review_run_scope_fk",
      columns: [t.namespace, t.workspaceId, t.userId, t.scopeKey],
      foreignColumns: [
        personalReviewScopes.namespace,
        personalReviewScopes.workspaceId,
        personalReviewScopes.userId,
        personalReviewScopes.scopeKey,
      ],
    }).onDelete("cascade"),
    unique("personal_review_run_once").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.dueAt
    ),
    uniqueIndex("personal_research_check_once")
      .on(t.namespace, t.workspaceId, t.userId, t.scopeKey, t.researchKey)
      .where(sql`${t.researchKey} is not null`),
    index("personal_research_due")
      .on(t.namespace, t.researchAvailableAt)
      .where(sql`${t.researchState} in ('pending', 'running')`),
    index("personal_review_contact_due")
      .on(t.namespace, t.contactAvailableAt)
      .where(sql`${t.contactState} in ('pending', 'running')`),
  ]
);
