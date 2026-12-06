import {
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  ReviewResearchResult,
  ReviewResearchStep,
} from "@shared/personal-memory/review-research";
import { chats } from "./chats";
import { agentSessions } from "./sessions";
import { workspaceMemberships } from "./workspaces";

const member = () => ({
  namespace: text("namespace").notNull(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
});
const instant = (name: string) =>
  timestamp(name, { mode: "date", precision: 3, withTimezone: true }).notNull();

export const webChatPilotEnrollments = pgTable(
  "webchat_pilot_enrollments",
  {
    ...member(),
    enrolledAt: instant("enrolled_at"),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.workspaceId, t.userId] }),
    foreignKey({
      name: "webchat_pilot_enrollment_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
  ]
);

// Published messages belong to chat history. Forgetting a private note can
// clear the entire derived review queue without deleting what was delivered.
export const webChatReviewPublications = pgTable(
  "webchat_review_publications",
  {
    ...member(),
    id: uuid("id").primaryKey(),
    scopeKey: text("scope_key").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    originTurnId: text("origin_turn_id").notNull(),
    originMessageId: text("origin_message_id").notNull(),
    originText: text("origin_text").notNull(),
    text: text("text").notNull(),
    sourceUrl: text("source_url").notNull(),
    sourceLabel: text("source_label").notNull(),
    materialKey: text("material_key").notNull(),
    evidence: jsonb("evidence")
      .$type<
        Pick<ReviewResearchResult, "summary" | "limitation"> & {
          baselineAnswer: string;
          steps: Pick<
            ReviewResearchStep,
            "tool" | "source" | "values" | "calculation" | "observation"
          >[];
        }
      >()
      .notNull(),
    createdAt: instant("created_at"),
  },
  (t) => [
    unique("webchat_review_material_once").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.scopeKey,
      t.materialKey
    ),
    index("webchat_review_publication_thread").on(
      t.namespace,
      t.workspaceId,
      t.userId,
      t.sessionId,
      t.createdAt,
      t.id
    ),
    foreignKey({
      name: "webchat_review_publication_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "webchat_review_publication_chat_fk",
      columns: [t.sessionId],
      foreignColumns: [chats.sessionId],
    }).onDelete("cascade"),
  ]
);
