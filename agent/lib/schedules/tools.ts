import type { ToolContext } from "eve/tools";
import { z } from "zod";
import type {
  createScheduledAgentJob,
  listScheduledAgentJobs,
} from "@db/services/scheduled-agent-jobs";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { scheduleTimingSchema } from "@shared/schedules/timing";

const schedulePrompt = z.string().trim().min(1).max(8_000);

export const scheduleRegistration = z.strictObject({
  kind: z.literal("schedule"),
  missedRunPolicy: z.enum(["run_latest", "catch_up"]).default("run_latest"),
  prompt: schedulePrompt,
  timing: scheduleTimingSchema,
});

export const scheduleEdit = z
  .strictObject({
    kind: z.literal("schedule"),
    prompt: schedulePrompt.optional(),
    timing: scheduleTimingSchema.optional(),
  })
  .refine(
    ({ prompt, timing }) => prompt !== undefined || timing !== undefined,
    "Provide a new time or description of the scheduled work."
  );

export function scheduleOwner(context: ToolContext) {
  const auth = context.session.auth.current;
  if (auth?.principalType !== "user") {
    throw new Error("An authenticated user is required to manage schedules.");
  }
  if (auth.attributes.conversationChannel === "telegram") {
    const principal = invitedTelegramPrincipal(context);
    if (!principal) throw new Error("An invited Telegram user is required.");
    return {
      conversation: {
        conversationChannel: "telegram" as const,
        conversationId: principal.principalId.slice("telegram:".length),
        telegramOriginSessionId: context.session.id,
        telegramTopicId: principal.attributes.telegramTopicId
          ? z.coerce
              .number()
              .int()
              .nonnegative()
              .parse(principal.attributes.telegramTopicId) || undefined
          : undefined,
      },
      scope: scopeFromPrincipal(principal),
    };
  }
  const conversationChannel = z
    .enum(["eve", "linq"])
    .parse(auth.attributes.conversationChannel);
  const conversationId =
    conversationChannel === "eve"
      ? context.session.id
      : z.string().startsWith("linq:").parse(auth.attributes.conversationId);
  return {
    conversation: { conversationChannel, conversationId },
    scope: scopeFromPrincipal(auth),
  };
}

export function scheduleReplyAnchor(context: ToolContext) {
  const auth = context.session.auth.current;
  if (invitedTelegramPrincipal(context)) {
    return z
      .string()
      .regex(/^[1-9]\d*$/u)
      .safeParse(auth?.attributes.telegramMessageId).data;
  }
  if (auth?.attributes.conversationChannel !== "linq") return undefined;
  const messageId = z.string().min(1).safeParse(auth.attributes.linqMessageId);
  return messageId.success ? messageId.data : undefined;
}

export function scheduleSummary(
  job: Awaited<ReturnType<typeof createScheduledAgentJob>>
) {
  return {
    createdAt: job.createdAt.toISOString(),
    id: `schedule:${job.id}`,
    kind: "schedule" as const,
    channel:
      job.conversationChannel === "eve" ? "web" : job.conversationChannel,
    lastError: job.lastError,
    lastRunAt: job.lastRunAt?.toISOString() ?? null,
    nextAt: job.nextRunAt?.toISOString() ?? null,
    prompt: job.prompt,
    status: job.status === "deleted" ? "cancelled" : job.status,
    timing: job.timing,
  };
}

export function scheduleListSummary(
  job: Awaited<ReturnType<typeof listScheduledAgentJobs>>[number]
) {
  const latestRun = job.latestRun;
  return {
    ...scheduleSummary(job),
    latestRun: latestRun
      ? {
          completedAt: latestRun.completedAt?.toISOString() ?? null,
          id: latestRun.id,
          lastError: latestRun.lastError,
          reportStatus: latestRun.reportStatus,
          ...(job.conversationChannel === "telegram" &&
            latestRun.reportStatus === "delivered" && {
              deliveredOutcome: latestRun.outcome,
            }),
          scheduledFor: latestRun.scheduledFor.toISOString(),
          sessionId: latestRun.workerSessionId,
          startedAt: latestRun.startedAt?.toISOString() ?? null,
          status: latestRun.status,
        }
      : null,
  };
}
