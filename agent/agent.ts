import { defineAgent, defineDynamic, type DynamicModelContext } from "eve";
import { calls } from "eve/events";
import { z } from "zod";
import { isMotiveChatChannel } from "@shared/chat/channel";
import { gateway, wrapLanguageModel } from "ai";
import { openRouterCostMiddleware } from "@agent/lib/openrouter-cost";
import { researchWorkerToolChoice } from "@agent/lib/research-worker-tool-choice";
import {
  personalReviewTools,
  telegramReviewTools,
  telegramTaskTools,
} from "@agent/lib/telegram-worker-tools";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  invitedTelegramPrincipal,
  scheduledTelegramPrincipal,
} from "@agent/lib/telegram-principal";
import { scheduledRunIdentity } from "@agent/lib/schedules/identity";
import { isTelegramTaskWorkerActive } from "@db/services/telegram-task-delivery";
import { isScheduledAgentRunLeaseActive } from "@db/services/scheduled-agent-run-leases";
import { isPersonalReviewWorkerLeaseActive } from "@db/services/personal-review-research";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { getGatewayModel } from "@db/services/settings";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { isSourceComparison, resolveModeValue } from "@agent/lib/mode";
import { openRouterHydrogen } from "@shared/chat/models";
import { env } from "@shared/environment";

const telegramTaskIdentity = z.object({
  principalType: z.literal("user"),
  principalId: z.string().regex(/^telegram:[1-9]\d{0,15}$/u),
  authenticator: z.literal("chat-task-worker"),
  issuer: z.literal("open-instinct"),
  attributes: z.object({
    conversationChannel: z.literal("telegram"),
    chatTaskId: z.uuid(),
    chatTaskRevision: z
      .string()
      .regex(/^\d+$/u)
      .transform(Number)
      .pipe(z.int().nonnegative()),
  }),
});
const toolStatus = z.object({
  status: z.string().optional(),
  readStatus: z.string().optional(),
});
const unresolvedOutcomes = new Set([
  "no_data",
  "not_found",
  "invalid_range",
  "error",
  "unavailable",
  "ambiguous",
  "ambiguous_company",
  "choose_table",
  "choose_sector",
]);

// A bounded question can still lead to missing evidence or an ambiguous
// instrument. Spend the ordinary research budget on recovery in this turn.
function calculationNeedsReview(ctx: DynamicModelContext) {
  if (!ctx.turn) return false;
  return calls(ctx.view, { kind: "tool", turnId: ctx.turn.id }).some(
    ({ outcome, output }) => {
      if (outcome === "failed") return true;
      if (outcome !== "completed") return false;
      const value = toolStatus.safeParse(output).data;
      return (
        value?.readStatus === "unavailable" ||
        unresolvedOutcomes.has(value?.status ?? "")
      );
    }
  );
}

export default defineAgent({
  build: {
    // Load optional browser, chart-rendering, and Google clients at runtime.
    externalDependencies: [
      "@googleapis/calendar",
      "@googleapis/gmail",
      "@googleapis/people",
      "@onkernel/browser-loop",
      "playwright-core",
      "chart.js",
      "@sparticuz/chromium",
      "@expo-google-fonts/nanum-gothic",
    ],
  },
  defaultTools: false,
  // eve resolves this before every model call, so the lease is rechecked per step.
  model: defineDynamic(async (ctx) => {
    const scheduledRun = scheduledRunIdentity(ctx.session.auth);
    if (
      scheduledRun &&
      !(await isScheduledAgentRunLeaseActive(
        scheduledRun.runId,
        scheduledRun.leaseToken
      ))
    ) {
      throw new Error("The scheduled run lease is no longer active.");
    }
    const caller = ctx.session.auth.current ?? ctx.session.auth.initiator;
    if (!caller) throw new Error("An authenticated user is required.");
    const scope = scopeFromPrincipal(caller);
    if (
      ctx.channel.kind === "channel:telegram" &&
      !invitedTelegramPrincipal(ctx)
    )
      throw new Error(
        "The Telegram session does not match its authorized private recipient."
      );
    const telegramReview = Boolean(
      scheduledRun &&
      [caller, ctx.session.auth.initiator].some(
        (actor) =>
          actor?.attributes.conversationChannel === "telegram" ||
          actor?.principalId.startsWith("telegram:")
      )
    );
    if (telegramReview && !scheduledTelegramPrincipal(ctx))
      throw new Error(
        "The scheduled Telegram session does not match its recipient."
      );
    const origin = ctx.session.auth.initiator ?? caller;
    const privateReview = origin.authenticator === "personal-review-worker";
    if (
      (privateReview || caller.authenticator === "personal-review-worker") &&
      (!privateReview ||
        ctx.channel.kind !== "channel:chat-task" ||
        caller.authenticator !== origin.authenticator ||
        caller.issuer !== "open-instinct" ||
        caller.principalType !== "user" ||
        caller.principalId !== origin.principalId ||
        caller.attributes.chatTaskId !== origin.attributes.chatTaskId ||
        caller.attributes.chatTaskRevision !==
          origin.attributes.chatTaskRevision ||
        !(await isPersonalReviewWorkerLeaseActive(
          runtimePersonalNoteNamespace(),
          scope,
          z.uuid().parse(caller.attributes.chatTaskId),
          z.uuid().parse(caller.attributes.chatTaskRevision)
        )))
    )
      throw new Error("The private research lease is no longer active.");
    const telegramTask =
      !privateReview &&
      (ctx.channel.kind === "channel:chat-task" ||
        origin.authenticator === "chat-task-worker" ||
        caller.authenticator === "chat-task-worker") &&
      [origin, caller].some(
        (p) =>
          p.attributes.conversationChannel === "telegram" ||
          p.principalId.startsWith("telegram:")
      );
    if (telegramTask) {
      const identity = telegramTaskIdentity.safeParse(caller).data;
      if (
        !identity ||
        ctx.channel.kind !== "channel:chat-task" ||
        !telegramTaskIdentity.safeParse(origin).success ||
        origin.principalId !== caller.principalId ||
        origin.attributes.chatTaskId !== identity.attributes.chatTaskId ||
        !(await isTelegramTaskWorkerActive(
          scope,
          identity.attributes.chatTaskId,
          identity.attributes.chatTaskRevision,
          ctx.session.id
        ))
      )
        throw new Error(
          "This Telegram research task is no longer active for this worker."
        );
    }
    const workerPolicy = privateReview
      ? personalReviewTools
      : telegramTask
        ? telegramTaskTools
        : telegramReview
          ? telegramReviewTools
          : undefined;
    const selection = await getGatewayModel(scope);
    if (selection !== openRouterHydrogen.id) {
      if (!workerPolicy) return selection;
      return {
        model: wrapLanguageModel({
          model: gateway(selection),
          middleware: workerPolicy,
        }),
      };
    }

    if (!env.OPENROUTER_API_KEY) {
      throw new Error("Gemini 4 Hydrogen requires OPENROUTER_API_KEY.");
    }
    const openRouter = createOpenRouter({ apiKey: env.OPENROUTER_API_KEY });
    // Only the current, authenticated assignment can select a shorter
    // reasoning budget. The calculation and evidence tools still verify the result.
    const boundedCalculation =
      ctx.channel.kind === "channel:chat-task" &&
      caller.authenticator === "chat-task-worker" &&
      caller.attributes.calculationOnly === "true";
    const chatReasoningEffort = resolveModeValue(ctx, {
      interactive: isMotiveChatChannel(ctx.channel.kind) ? "low" : null,
      "chat-task-worker":
        isSourceComparison(ctx) ||
        (boundedCalculation && !calculationNeedsReview(ctx))
          ? "low"
          : "medium",
    });
    return {
      model: wrapLanguageModel({
        middleware: [
          ...(workerPolicy ? [workerPolicy] : []),
          openRouterCostMiddleware,
          ...researchWorkerToolChoice(ctx),
        ],
        model: openRouter.chat(openRouterHydrogen.modelId, {
          extraBody: { max_tokens: 8_192 },
          ...(chatReasoningEffort && {
            provider: { sort: "latency", allow_fallbacks: true },
            reasoning: { effort: chatReasoningEffort },
          }),
        }),
      }),
      modelContextWindowTokens: 1_048_576,
    };
  }),
  reasoning: "low",
  compaction: {
    threshold: 0.7,
  },
});
