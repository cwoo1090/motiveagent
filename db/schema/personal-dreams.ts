import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { DreamConnection } from "@shared/personal-memory/dreaming";
import { agentSessions } from "./sessions";
import { workspaceMemberships } from "./workspaces";

const scopeColumns = () => ({
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  scopeKey: text("scope_key").notNull(),
});
const instant = (name: string) =>
  timestamp(name, {
    mode: "date",
    withTimezone: true,
    precision: 3,
  });

export const personalDreamScopes = pgTable(
  "personal_dream_scopes",
  {
    ...scopeColumns(),
    namespace: text("namespace").notNull(),
    lastActivityAt: instant("last_activity_at").notNull(),
    availableAt: instant("available_at").notNull(),
    leaseToken: uuid("lease_token"),
    attempts: integer("attempts").notNull().default(0),
    researchCasesInitialized: boolean("research_cases_initialized")
      .notNull()
      .default(false),
  },
  (t) => [
    primaryKey({
      columns: [t.workspaceId, t.userId, t.scopeKey],
      name: "personal_dream_scope_pk",
    }),
    foreignKey({
      name: "personal_dream_scope_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    index("personal_dream_due").on(
      t.namespace,
      t.availableAt,
      t.lastActivityAt
    ),
  ]
);

export const personalDreamInsights = pgTable(
  "personal_dream_insights",
  {
    ...scopeColumns(),
    id: uuid("id").notNull().defaultRandom(),
    revision: integer("revision").notNull(),
    premiseIds: uuid("premise_ids").array().notNull(),
    evidenceFingerprint: text("evidence_fingerprint").notNull(),
    dismissed: boolean("dismissed").notNull().default(false),
    content: jsonb("content").$type<Omit<DreamConnection, "id" | "revision">>(),
    updatedAt: instant("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.workspaceId, t.userId, t.scopeKey, t.id],
      name: "personal_dream_insight_pk",
    }),
    foreignKey({
      name: "personal_dream_insight_scope_fk",
      columns: [t.workspaceId, t.userId, t.scopeKey],
      foreignColumns: [
        personalDreamScopes.workspaceId,
        personalDreamScopes.userId,
        personalDreamScopes.scopeKey,
      ],
    }).onDelete("cascade"),
    uniqueIndex("personal_dream_insight_basis")
      .on(t.workspaceId, t.userId, t.scopeKey, t.premiseIds)
      .where(sql`${t.dismissed} = false`),
    index("personal_dream_insight_parents").using("gin", t.premiseIds),
    index("personal_dream_insight_recent")
      .on(t.workspaceId, t.userId, t.scopeKey, t.updatedAt.desc())
      .where(sql`${t.content} is not null`),
  ]
);

// The cursor stores only an admitted capture ordinal. Transcript text stays
// with the original session and is re-read for a single leased review.
export const personalTranscriptReviews = pgTable(
  "personal_transcript_reviews",
  {
    ...scopeColumns(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    throughOrdinal: bigint("through_ordinal", { mode: "number" })
      .notNull()
      .default(0),
    profileThroughOrdinal: bigint("profile_through_ordinal", { mode: "number" })
      .notNull()
      .default(0),
    availableAt: instant("available_at").notNull(),
    leaseToken: uuid("lease_token"),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    primaryKey({
      columns: [t.workspaceId, t.userId, t.scopeKey, t.sessionId],
      name: "transcript_review_pk",
    }),
    foreignKey({
      name: "transcript_review_scope_fk",
      columns: [t.workspaceId, t.userId, t.scopeKey],
      foreignColumns: [
        personalDreamScopes.workspaceId,
        personalDreamScopes.userId,
        personalDreamScopes.scopeKey,
      ],
    }).onDelete("cascade"),
  ]
);
