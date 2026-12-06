import { randomUUID } from "node:crypto";
import { and, eq, inArray, lte } from "drizzle-orm";
import {
  db,
  telegramFindingDeliveries as queue,
  webChatPilotEnrollments as enrollments,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";

export async function enqueueTelegramFinding(
  tx: PersonalMemoryTransaction,
  namespace: string,
  scope: AccessScope,
  sessionId: string,
  findingId: string
) {
  if (!scope.userId.startsWith("telegram:")) return;
  // The publishing transaction already holds the same owner lock as opt-out.
  const [enrollment] = await tx
    .select({ id: enrollments.userId })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.namespace, namespace),
        eq(enrollments.workspaceId, scope.workspaceId),
        eq(enrollments.userId, scope.userId)
      )
    )
    .limit(1);
  if (enrollment)
    await tx
      .insert(queue)
      .values({ namespace, ...scope, sessionId, findingId })
      .onConflictDoNothing();
}

export async function claimTelegramFinding(
  namespace: string,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select()
      .from(queue)
      .where(
        and(
          eq(queue.namespace, namespace),
          inArray(queue.status, ["pending", "leased"]),
          lte(queue.availableAt, now)
        )
      )
      .orderBy(queue.availableAt, queue.findingId)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!item) return null;
    const leaseToken = randomUUID();
    await tx
      .update(queue)
      .set({
        status: "leased",
        leaseToken,
        availableAt: new Date(now.getTime() + 120000),
      })
      .where(key(item));
    return { ...item, leaseToken };
  });
}

function key(
  item: Pick<
    typeof queue.$inferSelect,
    "namespace" | "workspaceId" | "userId" | "findingId"
  >
) {
  return and(
    eq(queue.namespace, item.namespace),
    eq(queue.workspaceId, item.workspaceId),
    eq(queue.userId, item.userId),
    eq(queue.findingId, item.findingId)
  );
}

type Job = NonNullable<Awaited<ReturnType<typeof claimTelegramFinding>>>;

export async function startFindingPart(job: Job, index: number) {
  const [sent] = await db
    .update(queue)
    .set({ status: "sending" })
    .where(
      and(
        key(job),
        eq(queue.leaseToken, job.leaseToken),
        eq(queue.status, "leased"),
        eq(queue.nextPart, index)
      )
    )
    .returning({ id: queue.findingId });
  if (!sent) throw new Error("This follow-up is no longer eligible.");
}

export async function checkpointFindingPart(job: Job, nextPart: number) {
  const [saved] = await db
    .update(queue)
    .set({
      status: "leased",
      nextPart,
      availableAt: new Date(Date.now() + 120000),
    })
    .where(
      and(
        key(job),
        eq(queue.leaseToken, job.leaseToken),
        eq(queue.status, "sending"),
        eq(queue.nextPart, nextPart - 1)
      )
    )
    .returning({ id: queue.findingId });
  if (!saved) throw new Error("The follow-up delivery lease changed.");
}

export async function finishTelegramFinding(
  job: Job,
  status: "pending" | "suppressed" | "delivered" | "uncertain"
) {
  await db
    .update(queue)
    .set({
      status,
      leaseToken: null,
      availableAt: new Date(Date.now() + 300000),
    })
    .where(and(key(job), eq(queue.leaseToken, job.leaseToken)));
}
