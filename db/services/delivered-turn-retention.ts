import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  lte,
  not,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  personalNotes,
  personalReviewScopes,
  personalReviewRuns,
  personalReviewedTurns as reviewed,
  webChatDeliveredTurns as delivered,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { telegramReviewEnabled } from "./webchat-pilot";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";

export function ownedDeliveredTurns(
  namespace: string,
  scope: AccessScope,
  scopeKey: string
) {
  return and(
    eq(delivered.namespace, namespace),
    eq(delivered.workspaceId, scope.workspaceId),
    eq(delivered.userId, scope.userId),
    eq(delivered.scopeKey, scopeKey)
  );
}

export function reviewedDelivery(tx: PersonalMemoryTransaction) {
  return exists(
    tx
      .select({ id: reviewed.turnId })
      .from(reviewed)
      .where(
        and(
          eq(reviewed.namespace, delivered.namespace),
          eq(reviewed.workspaceId, delivered.workspaceId),
          eq(reviewed.userId, delivered.userId),
          eq(reviewed.scopeKey, delivered.scopeKey),
          eq(reviewed.sessionId, delivered.sessionId),
          eq(reviewed.turnId, delivered.turnId)
        )
      )
  );
}

export async function pruneReviewedDeliveries(
  tx: PersonalMemoryTransaction,
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string
) {
  // Keep the ordinary recent history as well as unread input and the later
  // conversation needed to detect withdrawals of an active investigation.
  const origin = alias(delivered, "open_review_origin");
  const collecting = exists(
    tx
      .select({ key: personalReviewScopes.scopeKey })
      .from(personalReviewScopes)
      .where(
        and(
          eq(personalReviewScopes.namespace, namespace),
          eq(personalReviewScopes.workspaceId, scope.workspaceId),
          eq(personalReviewScopes.userId, scope.userId),
          eq(personalReviewScopes.scopeKey, scopeKey),
          telegramReviewEnabled(
            namespace,
            delivered.userId,
            delivered.workspaceId,
            delivered.deliveredAt
          )
        )
      )
  );
  const openInvestigation = exists(
    tx
      .select({ id: personalReviewRuns.id })
      .from(personalReviewRuns)
      .innerJoin(
        origin,
        and(
          eq(origin.namespace, personalReviewRuns.namespace),
          eq(origin.workspaceId, personalReviewRuns.workspaceId),
          eq(origin.userId, personalReviewRuns.userId),
          eq(origin.scopeKey, personalReviewRuns.scopeKey),
          sql`${origin.sessionId} = ${personalReviewRuns.decision}->'origin'->>'sessionId' and ${origin.turnId} = ${personalReviewRuns.decision}->'origin'->>'turnId'`
        )
      )
      .where(
        and(
          eq(personalReviewRuns.namespace, namespace),
          eq(personalReviewRuns.workspaceId, scope.workspaceId),
          eq(personalReviewRuns.userId, scope.userId),
          eq(personalReviewRuns.scopeKey, scopeKey),
          or(
            inArray(personalReviewRuns.researchState, ["pending", "running"]),
            inArray(personalReviewRuns.contactState, ["pending", "running"])
          ),
          lte(origin.deliveredAt, delivered.deliveredAt)
        )
      )
  );
  // A late callback can arrive after its timestamp has fallen outside recent
  // history. Keep the latest terminal privacy boundary for that case.
  const barrier = alias(delivered, "later_opaque_delivery");
  const newerBarrier = tx
    .select({ id: barrier.turnId })
    .from(barrier)
    .where(
      and(
        eq(barrier.namespace, namespace),
        eq(barrier.workspaceId, scope.workspaceId),
        eq(barrier.userId, scope.userId),
        eq(barrier.scopeKey, scopeKey),
        eq(barrier.question, ""),
        sql`${barrier.turnId} not like 'pending:%'`,
        sql`${barrier.deliveredAt} > ${delivered.deliveredAt}`
      )
    );
  const old = await tx
    .select({ turnId: delivered.turnId })
    .from(delivered)
    .where(
      and(
        ownedDeliveredTurns(namespace, scope, scopeKey),
        eq(delivered.sessionId, sessionId),
        or(reviewedDelivery(tx), not(collecting)),
        not(openInvestigation),
        or(
          not(collecting),
          sql`${delivered.question} <> '' or ${delivered.turnId} like 'pending:%'`,
          exists(newerBarrier)
        ),
        not(
          exists(
            tx
              .select({ id: personalNotes.id })
              .from(personalNotes)
              .where(
                and(
                  eq(personalNotes.workspaceId, scope.workspaceId),
                  eq(personalNotes.userId, scope.userId),
                  eq(personalNotes.scopeKey, scopeKey),
                  isNotNull(personalNotes.content),
                  sql`((${personalNotes.questionOrigin}->>'sessionId' = ${delivered.sessionId} and ${personalNotes.questionOrigin}->>'sourceId'=ANY(${delivered.originMessageIds})) or exists (select 1 from jsonb_array_elements(${personalNotes.content}->'sources') as src
             where src->>'kind' = 'user_message' and src->>'sessionId' = ${delivered.sessionId} and src->>'sourceId' = ANY(${delivered.originMessageIds})))`
                )
              )
          )
        )
      )
    )
    .orderBy(desc(delivered.deliveredAt), desc(delivered.turnId))
    .offset(24)
    .limit(32);
  if (old.length)
    await tx.delete(delivered).where(
      and(
        ownedDeliveredTurns(namespace, scope, scopeKey),
        eq(delivered.sessionId, sessionId),
        inArray(
          delivered.turnId,
          old.map((row) => row.turnId)
        )
      )
    );
}
