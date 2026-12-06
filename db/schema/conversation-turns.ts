import { integer, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { ArchivedConversationTurn } from "@shared/personal-memory/transcript";
import { agentSessions } from "./sessions";

export const conversationTurns = pgTable(
  "conversation_turns",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    turnSequence: integer("turn_sequence").notNull(),
    transcript: jsonb("transcript").$type<ArchivedConversationTurn>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.turnId] })]
);
