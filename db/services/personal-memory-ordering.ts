import { and, eq, lte, or, sql } from "drizzle-orm";
import {
  type db,
  personalMemoryCaptures,
  personalMemoryWatermarks,
  workspaceMemberships,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";

export type PersonalMemoryTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

export function captureOwner(scope: AccessScope, scopeKey: string) {
  return and(
    eq(personalMemoryCaptures.workspaceId, scope.workspaceId),
    eq(personalMemoryCaptures.userId, scope.userId),
    eq(personalMemoryCaptures.scopeKey, scopeKey)
  );
}

export async function lockMemoryOwner(
  tx: PersonalMemoryTransaction,
  scope: AccessScope
) {
  await tx
    .select({ id: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, scope.workspaceId),
        eq(workspaceMemberships.userId, scope.userId)
      )
    )
    .for("update");
}

export async function fenceMemoryCaptures(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  through: Date,
  turn?: { sessionId: string; turnSequence: number }
) {
  const table = personalMemoryWatermarks;
  await tx
    .insert(table)
    .values({ ...scope, scopeKey, explicitThrough: through })
    .onConflictDoUpdate({
      target: [table.workspaceId, table.userId, table.scopeKey],
      set: {
        explicitThrough: sql`greatest(${table.explicitThrough}, excluded.explicit_through)`,
      },
    });
  await tx
    .update(personalMemoryCaptures)
    .set({ disposition: "superseded", sources: null, leaseToken: null })
    .where(
      and(
        captureOwner(scope, scopeKey),
        eq(personalMemoryCaptures.disposition, "pending"),
        or(
          lte(personalMemoryCaptures.observedAt, through),
          turn &&
            and(
              eq(personalMemoryCaptures.sessionId, turn.sessionId),
              lte(personalMemoryCaptures.turnSequence, turn.turnSequence)
            )
        )
      )
    );
}
