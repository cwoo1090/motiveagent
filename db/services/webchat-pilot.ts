import { and, eq, or, sql } from "drizzle-orm";
import { db, telegramFollowupOptOuts, webChatPilotEnrollments } from "@db";
import { isInvitedTelegramUser } from "./telegram-invitations";
import { env } from "@shared/environment";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  accessScopeForUser,
  type AccessScope,
} from "@shared/identity/access-scope";
import { lockMemoryOwner } from "./personal-memory-ordering";
import { ensureScope } from "./scope";

export function isWebChatPilotAvailable(scope: AccessScope) {
  return (
    env.MOTIVE_PROACTIVE_REVIEW === "1" &&
    scope.userId === env.MOTIVE_WEBCHAT_PILOT_USER_ID
  );
}

// Enrollment still grants delivery explicitly. A Telegram account owns its own
// personal workspace; web pilot admission remains the configured web identity.
export function reviewChannel(scope: AccessScope) {
  return scope.userId.startsWith("telegram:")
    ? "channel:telegram"
    : "channel:eve";
}

function ownsTelegramWorkspace(scope: AccessScope) {
  return (
    /^telegram:[1-9][0-9]{0,15}$/u.test(scope.userId) &&
    scope.workspaceId === accessScopeForUser(scope.userId).workspaceId
  );
}

export function canEnrollForReview(scope: AccessScope) {
  return (
    isWebChatPilotAvailable(scope) ||
    (env.MOTIVE_PROACTIVE_REVIEW === "1" && ownsTelegramWorkspace(scope))
  );
}

export function reviewPilotOwner(column: AnyPgColumn) {
  const web = env.MOTIVE_WEBCHAT_PILOT_USER_ID;
  return or(
    web ? eq(column, web) : undefined,
    sql`${column} ~ '^telegram:[1-9][0-9]{0,15}$'`
  );
}

// WebChat's private review engine can run without its one-person publishing pilot.
// Telegram research is collected and processed only during the owner's opted-in interval.
export function telegramReviewEnabled(
  namespace: string,
  userId: AnyPgColumn,
  workspaceId: AnyPgColumn,
  activity: AnyPgColumn | Date
) {
  const cutoff = activity instanceof Date ? activity.toISOString() : activity;
  return sql`(${userId} not like 'telegram:%' or exists(select 1 from ${webChatPilotEnrollments} where ${webChatPilotEnrollments.namespace}=${namespace} and ${webChatPilotEnrollments.userId}=${userId} and ${webChatPilotEnrollments.workspaceId}=${workspaceId} and ${webChatPilotEnrollments.enrolledAt} <= ${cutoff}::timestamptz))`;
}

function enrollment(namespace: string, scope: AccessScope) {
  return and(
    eq(webChatPilotEnrollments.namespace, namespace),
    eq(webChatPilotEnrollments.workspaceId, scope.workspaceId),
    eq(webChatPilotEnrollments.userId, scope.userId)
  );
}

function optOut(namespace: string, scope: AccessScope) {
  return and(
    eq(telegramFollowupOptOuts.namespace, namespace),
    eq(telegramFollowupOptOuts.workspaceId, scope.workspaceId),
    eq(telegramFollowupOptOuts.userId, scope.userId)
  );
}

async function enroll(
  tx: Pick<typeof db, "insert">,
  namespace: string,
  scope: AccessScope
) {
  await tx
    .insert(webChatPilotEnrollments)
    .values({ namespace, ...scope, enrolledAt: sql`clock_timestamp()` })
    .onConflictDoNothing();
}

// Initial admission uses the same owner lock as /alerts_off. Existing
// enrollments and opt-outs are a read-only fast path on every later turn.
export async function initializeTelegramFollowUps(
  namespace: string,
  scope: AccessScope
) {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1" || !ownsTelegramWorkspace(scope))
    return { available: false, enabled: false };
  const [invited, known] = await Promise.all([
    isInvitedTelegramUser(scope.userId.slice("telegram:".length)),
    db
      .select({ enabled: sql<boolean>`false`.as("enabled") })
      .from(telegramFollowupOptOuts)
      .where(optOut(namespace, scope))
      .unionAll(
        db
          .select({ enabled: sql<boolean>`true`.as("enabled") })
          .from(webChatPilotEnrollments)
          .where(enrollment(namespace, scope))
      )
      .limit(1),
  ]);
  if (!invited) return { available: false, enabled: false };
  const [stored] = known;
  if (stored) return { available: true, enabled: stored.enabled };
  await ensureScope(scope);
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const [disabled] = await tx
      .select({ id: telegramFollowupOptOuts.userId })
      .from(telegramFollowupOptOuts)
      .where(optOut(namespace, scope))
      .limit(1);
    if (disabled) return { available: true, enabled: false };
    await enroll(tx, namespace, scope);
    return { available: true, enabled: true };
  });
}

export async function readWebChatPilot(
  namespace: string,
  scope: AccessScope,
  reader: Pick<typeof db, "select"> = db
) {
  if (!canEnrollForReview(scope)) return { available: false, enabled: false };
  const [row] = await reader
    .select({ enrolledAt: webChatPilotEnrollments.enrolledAt })
    .from(webChatPilotEnrollments)
    .where(enrollment(namespace, scope))
    .limit(1);
  return { available: true, enabled: Boolean(row) };
}

export async function setWebChatPilot(
  namespace: string,
  scope: AccessScope,
  enabled: boolean
) {
  const telegram = ownsTelegramWorkspace(scope);
  if (
    telegram &&
    !(await isInvitedTelegramUser(scope.userId.slice("telegram:".length)))
  )
    return { available: false, enabled: false };
  // A temporarily paused deployment must still honor withdrawals.
  if (!canEnrollForReview(scope) && (enabled || !telegram))
    return { available: false, enabled: false };
  if (enabled || telegram) await ensureScope(scope);
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    if (enabled) {
      if (telegram)
        await tx
          .delete(telegramFollowupOptOuts)
          .where(optOut(namespace, scope));
      await enroll(tx, namespace, scope);
    } else {
      if (telegram)
        await tx
          .insert(telegramFollowupOptOuts)
          .values({ namespace, ...scope })
          .onConflictDoNothing();
      await tx
        .delete(webChatPilotEnrollments)
        .where(enrollment(namespace, scope));
    }
  });
  return { available: true, enabled };
}
