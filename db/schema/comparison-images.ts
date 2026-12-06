import {
  foreignKey,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { ComparisonImage } from "@shared/chat/comparison-image/contract";
import { workspaceMemberships } from "./workspaces";

export const comparisonImages = pgTable(
  "comparison_images",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    callId: text("call_id").notNull(),
    spec: jsonb("spec").$type<ComparisonImage>().notNull(),
    png: text("png"),
    leaseUntil: timestamp("lease_until", { withTimezone: true, precision: 3 }),
  },
  (t) => [
    foreignKey({
      name: "comparison_images_membership_fkey",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    unique("comparison_images_call_key").on(
      t.workspaceId,
      t.userId,
      t.sessionId,
      t.callId
    ),
  ]
);
