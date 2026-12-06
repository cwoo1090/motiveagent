import { and, asc, eq, lte, or, isNull, sql } from "drizzle-orm";
import {
  db,
  comparisonImages as images,
  telegramComparisonPhotos as photos,
  chatTasks as tasks,
  telegramInvitations,
  telegramConversationResets as resets,
} from "@db";
import { isConfiguredTelegramUser } from "@shared/identity/telegram";
import {
  accessScopeForUser,
  type AccessScope,
} from "@shared/identity/access-scope";

type Route = Pick<
  typeof photos.$inferInsert,
  "topicId" | "replyMessageId" | "conversationStart" | "taskId" | "revision"
>;

// Only bind a comparison actually issued to this private recipient in this session.
// Replays keep the original reply anchor. Worker routing is committed with its final text receipt.
export async function stageTelegramComparison(
  scope: AccessScope,
  sessionId: string,
  image: { id?: string; callId?: string },
  route: Route,
  connection: Pick<typeof db, "select" | "insert"> = db
) {
  if (
    !/^telegram:[1-9]\d{0,15}$/u.test(scope.userId) ||
    accessScopeForUser(scope.userId).workspaceId !== scope.workspaceId ||
    (!image.id && !image.callId)
  )
    return undefined;
  const [owned] = await connection
    .select({ id: images.id })
    .from(images)
    .where(
      and(
        eq(images.userId, scope.userId),
        eq(images.workspaceId, scope.workspaceId),
        eq(images.sessionId, sessionId),
        image.id
          ? eq(images.id, image.id)
          : eq(images.callId, image.callId ?? "")
      )
    )
    .limit(1);
  if (!owned) return undefined;
  await connection
    .insert(photos)
    .values({ ...route, imageId: owned.id })
    .onConflictDoNothing();
  return owned.id;
}

const due = and(
  eq(photos.state, "pending"),
  lte(photos.availableAt, sql`now()`)
);
export function dueTelegramComparisons() {
  return db
    .select({ id: photos.imageId })
    .from(photos)
    .where(due)
    .orderBy(asc(photos.availableAt))
    .limit(20);
}
export async function claimTelegramComparisonPreparation(id: string) {
  const lease = new Date(Date.now() + 60_000);
  const [dueJob] = await db
    .update(photos)
    .set({ availableAt: lease })
    .where(and(eq(photos.imageId, id), due))
    .returning({ id: photos.imageId });
  if (!dueJob) return undefined;
  const [job] = await db
    .select({
      id: photos.imageId,
      topicId: photos.topicId,
      replyMessageId: photos.replyMessageId,
      conversationStart: photos.conversationStart,
      userId: images.userId,
      workspaceId: images.workspaceId,
    })
    .from(photos)
    .innerJoin(images, eq(images.id, photos.imageId))
    .where(eq(photos.imageId, id))
    .limit(1);
  return job && { ...job, lease };
}
export async function claimTelegramComparisonSend(
  job: NonNullable<
    Awaited<ReturnType<typeof claimTelegramComparisonPreparation>>
  >
) {
  const chatId = job.userId.slice("telegram:".length);
  const [claim] = await db
    .update(photos)
    .set({ state: "sending" })
    .where(
      and(
        eq(photos.imageId, job.id),
        eq(photos.state, "pending"),
        eq(photos.availableAt, job.lease),
        isConfiguredTelegramUser(chatId)
          ? undefined
          : sql`exists(select 1 from ${telegramInvitations} where ${telegramInvitations.redeemedUserId}=${chatId})`,
        sql`${photos.conversationStart} is not distinct from (select max(${resets.messageId}) from ${resets} where ${resets.userId}=${job.userId} and ${resets.workspaceId}=${job.workspaceId} and ${resets.topicId}=${photos.topicId})`,
        or(
          isNull(photos.taskId),
          sql`exists (select 1 from ${tasks} where ${tasks.id}=${photos.taskId} and ${tasks.comparisonImageId}=${photos.imageId} and ${tasks.revision}=${photos.revision} and ${tasks.status}='completed')`
        )
      )
    )
    .returning({ id: photos.imageId });
  return Boolean(claim);
}
export async function settleTelegramComparison(
  id: string,
  from: "sending" | "pending",
  state: typeof photos.$inferSelect.state,
  retrySeconds = 60,
  lease?: Date
) {
  await db
    .update(photos)
    .set({
      state,
      ...(state === "pending" && {
        availableAt: new Date(Date.now() + retrySeconds * 1000),
      }),
    })
    .where(
      and(
        eq(photos.imageId, id),
        eq(photos.state, from),
        lease ? eq(photos.availableAt, lease) : undefined
      )
    );
}
