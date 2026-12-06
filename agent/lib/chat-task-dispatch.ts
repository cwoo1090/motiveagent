import { z } from "zod";
import type { ScheduleToFn } from "eve/schedules";
import { deliverTelegramTaskResult } from "./telegram-task-delivery";
import chatTaskChannel from "@agent/channels/chat-task";
import {
  getPendingTelegramTaskDispatch,
  isTelegramTaskWorkerActive,
} from "@db/services/telegram-task-delivery";
import { failChatTaskDispatch } from "@db/services/chat-tasks";
import type { ComparisonScope } from "@shared/chat/message-delivery";
import type { AccessScope } from "@shared/identity/access-scope";

export async function sendChatTaskWorker(
  to: ScheduleToFn,
  {
    scope,
    taskId,
    revision,
    conversationChannel,
    turnPolicy,
    prompt,
    comparisonScope,
    calculationOnly,
  }: {
    scope: AccessScope;
    taskId: string;
    revision: number;
    conversationChannel: "eve" | "telegram";
    turnPolicy: "queue" | "steer";
    prompt: string;
    comparisonScope?: ComparisonScope | "none" | "inherit";
    calculationOnly: boolean;
  }
) {
  const worker = await to(chatTaskChannel, { taskId }).send(prompt, {
    auth: {
      attributes: {
        conversationChannel,
        chatTaskId: taskId,
        chatTaskRevision: String(revision),
        workspaceId: scope.workspaceId,
        ...((calculationOnly || turnPolicy === "steer") && {
          calculationOnly: String(calculationOnly),
        }),
        ...(comparisonScope === "inherit" || comparisonScope === "none"
          ? { comparisonScope }
          : comparisonScope && {
              sourceComparison: "true",
              comparisonScope: JSON.stringify(comparisonScope),
            }),
      },
      authenticator: "chat-task-worker",
      issuer: "open-instinct",
      principalId: scope.userId,
      principalType: "user",
    },
    idempotencyKey: `${taskId}:${String(revision)}`,
    turnPolicy,
  });
  return worker.sessionId;
}

// Both the main tool and cron call this with the same Eve admission key. The
// persisted first assignment is authoritative even if the model changes wording on retry.
export async function admitTelegramResearchTask(
  to: ScheduleToFn,
  scope: AccessScope,
  taskId: string,
  revision: number
) {
  const job = await getPendingTelegramTaskDispatch(taskId, revision);
  if (
    !job ||
    job.scope.userId !== scope.userId ||
    job.scope.workspaceId !== scope.workspaceId
  )
    return;
  const { prompt, comparisonScope, calculationOnly } = job.dispatch;
  let sessionId: string;
  try {
    sessionId = await sendChatTaskWorker(to, {
      scope,
      taskId,
      revision,
      conversationChannel: "telegram",
      turnPolicy: job.dispatch.steer ? "steer" : "queue",
      prompt,
      comparisonScope,
      calculationOnly,
    });
  } catch (error) {
    // A rejected admission leaves no live worker. The failure report will be
    // eligible for delivery once the acknowledgement is confirmed.
    // Transport interruption/overload has uncertain admission; cron reuses its key.
    const rejection = z
      .object({
        status: z.union([
          z.literal(400),
          z.literal(401),
          z.literal(403),
          z.literal(404),
          z.literal(413),
          z.literal(422),
        ]),
      })
      .safeParse(error);
    if (
      rejection.success ||
      Date.now() - job.registeredAt.getTime() >= 5 * 60_000
    ) {
      await failChatTaskDispatch(taskId, revision);
      // No worker hook fires for an admission rejection. The ordinary result
      // claim still checks the ACK, revision, terminal task and prior receipts.
      await deliverTelegramTaskResult(scope, taskId, revision).catch(() => {
        console.warn("[telegram-research] deferred admission failure delivery");
      });
    }
    throw error;
  }
  // A delayed admission of the previous revision must not bind a replacement
  // worker after a user has already steered or stopped this investigation.
  await isTelegramTaskWorkerActive(scope, taskId, revision, sessionId);
}
