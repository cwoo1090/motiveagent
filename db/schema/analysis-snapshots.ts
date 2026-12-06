import {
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
import type { JsonValue } from "eve/events";
import { agentSessions } from "./sessions";
import { chatTasks } from "./chat-tasks";

interface AnalysisFileReference {
  id: string;
  filename: string;
  sha256: string;
  source?: {
    url: string;
    title?: string;
    retrievedAt?: string;
    requestedUrl?: string;
    tableIndex?: number;
    dailyPrices?: {
      symbol: string;
      unit: "USD" | "KRW" | "POINTS";
      timeZone: string;
      from: string;
      through: string;
      firstDate: string;
      lastDate: string;
      count: number;
    };
  };
}

export const analysisFiles = pgTable(
  "analysis_files",
  {
    chatSessionId: text("chat_session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    content: text("content").notNull(),
  },
  (t) => [primaryKey({ columns: [t.chatSessionId, t.sha256] })]
);

export const analysisSnapshots = pgTable(
  "analysis_snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    chatSessionId: text("chat_session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => chatTasks.id, { onDelete: "cascade" }),
    taskTitle: text("task_title").notNull(),
    revision: integer("revision").notNull(),
    workerSessionId: text("worker_session_id").notNull(),
    callId: text("call_id").notNull(),
    code: text("code").notNull(),
    files: jsonb("files").$type<AnalysisFileReference[]>().notNull(),
    sources: jsonb("sources")
      .$type<{ url: string; passage: string }[]>()
      .notNull(),
    output: jsonb("output").$type<{ result: JsonValue }>().notNull(),
    createdAt: timestamp("created_at", { precision: 3, withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique("analysis_snapshots_run_key").on(
      t.taskId,
      t.revision,
      t.workerSessionId,
      t.callId
    ),
    index("analysis_snapshots_chat_idx").on(
      t.chatSessionId,
      t.createdAt.desc(),
      t.id.desc()
    ),
  ]
);
