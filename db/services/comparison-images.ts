import { and, eq, isNull, or, lt, sql } from "drizzle-orm";
import { db, comparisonImages as images } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type { ComparisonImage } from "@shared/chat/comparison-image/contract";

const owned = (scope: AccessScope, id: string) =>
  and(
    eq(images.id, id),
    eq(images.workspaceId, scope.workspaceId),
    eq(images.userId, scope.userId)
  );

export async function registerComparisonImage(
  scope: AccessScope,
  sessionId: string,
  callId: string,
  spec: ComparisonImage
) {
  const [row] = await db
    .insert(images)
    .values({ ...scope, sessionId, callId, spec })
    .onConflictDoUpdate({
      target: [
        images.workspaceId,
        images.userId,
        images.sessionId,
        images.callId,
      ],
      set: { callId },
    })
    .returning({ id: images.id });
  if (!row) throw new Error("Could not register comparison image.");
  return row.id;
}

export async function loadComparisonPng(scope: AccessScope, id: string) {
  const [row] = await db
    .select({ png: images.png })
    .from(images)
    .where(owned(scope, id))
    .limit(1);
  return row;
}

export async function claimComparisonRender(scope: AccessScope, id: string) {
  const [row] = await db
    .update(images)
    .set({ leaseUntil: sql`now() + interval '30 seconds'` })
    .where(
      and(
        owned(scope, id),
        isNull(images.png),
        or(isNull(images.leaseUntil), lt(images.leaseUntil, sql`now()`))
      )
    )
    .returning({ spec: images.spec, lease: images.leaseUntil });
  return row;
}
export async function finishComparisonRender(
  scope: AccessScope,
  id: string,
  lease: Date,
  png: Buffer | null
) {
  await db
    .update(images)
    .set({ png: png?.toString("base64") ?? null, leaseUntil: null })
    .where(and(owned(scope, id), eq(images.leaseUntil, lease)));
}

export async function findComparisonImage(
  scope: AccessScope,
  sessionId: string,
  callId: string
) {
  const [row] = await db
    .select({ id: images.id })
    .from(images)
    .where(
      and(
        eq(images.workspaceId, scope.workspaceId),
        eq(images.userId, scope.userId),
        eq(images.sessionId, sessionId),
        eq(images.callId, callId)
      )
    )
    .limit(1);
  return row?.id;
}
