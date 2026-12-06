import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { workspaceMemberships } from "./workspaces";

export const telegramFollowupOptOuts = pgTable(
  "telegram_followup_opt_outs",
  {
    namespace: text("namespace").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    disabledAt: timestamp("disabled_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.workspaceId, t.userId] }),
    check(
      "telegram_followup_off_account",
      sql`${t.userId} ~ '^telegram:[1-9][0-9]{0,15}$'`
    ),
    foreignKey({
      name: "telegram_followup_off_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
  ]
);
