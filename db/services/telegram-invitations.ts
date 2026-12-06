import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { db, telegramInvitations } from "@db";
import { isConfiguredTelegramUser } from "@shared/identity/telegram";

const numericId = /^[1-9]\d{0,15}$/u;
const usernamePattern = /^[a-z0-9_]{1,32}$/u;
const existingAccount = z.object({
  cause: z.object({
    code: z.literal("23505"),
    constraint: z.literal("telegram_invitations_redeemed_user_id_unique"),
  }),
});
const invitePattern = /^i_[A-Za-z0-9_-]{43}$/u;

function tokenHash(payload: string) {
  return createHash("sha256").update(payload).digest("hex");
}

export async function issueTelegramInvitation(username: string) {
  const expectedUsername = username.replace(/^@/u, "").toLowerCase();
  if (!usernamePattern.test(expectedUsername))
    throw new Error("Invalid Telegram username.");
  const payload = `i_${randomBytes(32).toString("base64url")}`;
  const issued = {
    tokenHash: tokenHash(payload),
    createdAt: sql`now()`,
    expiresAt: sql`now() + interval '2 hours'`,
  };
  const [row] = await db
    .insert(telegramInvitations)
    .values({ expectedUsername, ...issued })
    .onConflictDoUpdate({
      target: telegramInvitations.expectedUsername,
      set: issued,
      setWhere: and(
        isNull(telegramInvitations.redeemedAt),
        lte(telegramInvitations.expiresAt, sql`now()`)
      ),
    })
    .returning({ expiresAt: telegramInvitations.expiresAt });
  if (!row)
    throw new Error("An active invitation or permanent grant already exists.");
  return payload;
}

export async function redeemTelegramInvitation(
  payload: string,
  username: string | undefined,
  userId: string
) {
  const expectedUsername = username?.toLowerCase();
  if (
    !expectedUsername ||
    !usernamePattern.test(expectedUsername) ||
    !invitePattern.test(payload) ||
    !numericId.test(userId)
  )
    return false;
  try {
    const [claimed] = await db
      .update(telegramInvitations)
      .set({ redeemedUserId: userId, redeemedAt: sql`now()` })
      .where(
        and(
          eq(telegramInvitations.expectedUsername, expectedUsername),
          eq(telegramInvitations.tokenHash, tokenHash(payload)),
          isNull(telegramInvitations.redeemedAt),
          gt(telegramInvitations.expiresAt, sql`now()`)
        )
      )
      .returning({ id: telegramInvitations.redeemedUserId });
    return Boolean(claimed);
  } catch (error) {
    if (existingAccount.safeParse(error).success) return false;
    throw error;
  }
}

export async function isInvitedTelegramUser(id: string) {
  if (!numericId.test(id)) return false;
  if (isConfiguredTelegramUser(id)) return true;
  const [grant] = await db
    .select({ id: telegramInvitations.redeemedUserId })
    .from(telegramInvitations)
    .where(eq(telegramInvitations.redeemedUserId, id))
    .limit(1);
  return Boolean(grant);
}
