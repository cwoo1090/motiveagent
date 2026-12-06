import {
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { PriceChartSnapshot } from "@shared/telegram-chart/contract";
import { workspaceMemberships } from "./workspaces";

export const priceCharts = pgTable(
  "price_charts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    snapshot: jsonb("snapshot").$type<PriceChartSnapshot>().notNull(),
    createdAt: timestamp("created_at", { precision: 3, withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "price_charts_membership_fkey",
      columns: [table.workspaceId, table.createdByUserId],
      foreignColumns: [
        workspaceMemberships.workspaceId,
        workspaceMemberships.userId,
      ],
    }).onDelete("cascade"),
    index("price_charts_owner_idx").on(
      table.workspaceId,
      table.createdByUserId
    ),
  ]
);
