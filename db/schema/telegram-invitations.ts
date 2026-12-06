import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const telegramInvitations = pgTable(
  "telegram_invitations",
  {
    expectedUsername: text("expected_username").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    redeemedUserId: text("redeemed_user_id").unique(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "telegram_invitation_username",
      sql`${table.expectedUsername} ~ '^[a-z0-9_]{1,32}$'`
    ),
    check(
      "telegram_invitation_digest",
      sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "telegram_invitation_lifetime",
      sql`${table.expiresAt} > ${table.createdAt}`
    ),
    check(
      "telegram_invitation_recipient",
      sql`(${table.redeemedAt} IS NULL) = (${table.redeemedUserId} IS NULL) AND (${table.redeemedUserId} IS NULL OR ${table.redeemedUserId} ~ '^[1-9][0-9]{0,15}$')`
    ),
  ]
);
