import { and, eq, exists } from "drizzle-orm";
import {
  agentSessions,
  personalReviewRuns as runs,
  webChatDeliveredTurns as turns,
  webChatReviewPublications as publications,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";

// Durable chat history has a longer lifetime than private memory. Only feed a
// published comparison back into autonomous research while both its original
// receipt and its private review still belong to this investor and deployment.
export function hasRetainedPublicationBasis(
  reader: Pick<PersonalMemoryTransaction, "select">
) {
  return and(
    exists(
      reader
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, publications.id),
            eq(runs.namespace, publications.namespace),
            eq(runs.workspaceId, publications.workspaceId),
            eq(runs.userId, publications.userId),
            eq(runs.scopeKey, publications.scopeKey)
          )
        )
    ),
    exists(
      reader
        .select({ id: turns.turnId })
        .from(turns)
        .where(
          and(
            eq(turns.namespace, publications.namespace),
            eq(turns.workspaceId, publications.workspaceId),
            eq(turns.userId, publications.userId),
            eq(turns.scopeKey, publications.scopeKey),
            eq(turns.sessionId, publications.sessionId),
            eq(turns.turnId, publications.originTurnId),
            eq(turns.question, publications.originText)
          )
        )
    )
  );
}

export function retainedReviewPublications(
  tx: PersonalMemoryTransaction,
  namespace: string,
  scope: AccessScope,
  scopeKey: string
) {
  return tx
    .select({
      id: publications.id,
      sessionId: publications.sessionId,
      originMessageId: publications.originMessageId,
      text: publications.text,
      createdAt: publications.createdAt,
      evidence: publications.evidence,
    })
    .from(publications)
    .innerJoin(
      agentSessions,
      and(
        eq(agentSessions.sessionId, publications.sessionId),
        eq(agentSessions.workspaceId, publications.workspaceId),
        eq(agentSessions.createdByUserId, publications.userId)
      )
    )
    .where(
      and(
        eq(publications.namespace, namespace),
        eq(publications.workspaceId, scope.workspaceId),
        eq(publications.userId, scope.userId),
        eq(publications.scopeKey, scopeKey),
        hasRetainedPublicationBasis(tx)
      )
    )
    .as("retained_review_publications");
}
