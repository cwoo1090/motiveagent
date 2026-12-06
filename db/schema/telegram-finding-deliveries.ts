import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { webChatPilotEnrollments } from "./review-publications";
import { agentSessions } from "./sessions";

export const telegramFindingDeliveries = pgTable(
  "telegram_finding_deliveries",
  {
    namespace: text("namespace").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.sessionId, { onDelete: "cascade" }),
    findingId: text("finding_id").notNull(),
    status: text("status", {
      enum: [
        "pending",
        "leased",
        "sending",
        "delivered",
        "suppressed",
        "uncertain",
      ],
    })
      .notNull()
      .default("pending"),
    leaseToken: uuid("lease_token"),
    availableAt: timestamp("available_at", {
      mode: "date",
      withTimezone: true,
      precision: 3,
    })
      .notNull()
      .defaultNow(),
    nextPart: integer("next_part").notNull().default(0),
  },
  (t) => [
    primaryKey({
      columns: [t.namespace, t.workspaceId, t.userId, t.findingId],
    }),
    check(
      "telegram_finding_state",
      sql`${t.status} in ('pending','leased','sending','delivered','suppressed','uncertain') and ${t.nextPart} >= 0`
    ),
    foreignKey({
      columns: [t.namespace, t.workspaceId, t.userId],
      foreignColumns: [
        webChatPilotEnrollments.namespace,
        webChatPilotEnrollments.workspaceId,
        webChatPilotEnrollments.userId,
      ],
      name: "telegram_finding_enrollment_fk",
    }).onDelete("cascade"),
    index("telegram_finding_due").on(t.namespace, t.status, t.availableAt),
  ]
);
