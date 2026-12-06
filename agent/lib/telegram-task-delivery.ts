import { postBrowserImage } from "./telegram/browser-image";
import { startTelegramComparisonPhoto } from "./telegram/comparison-photo";
import { showTelegramTyping } from "./telegram/typing";
import { setTimeout as delay } from "node:timers/promises";
import { postTelegramText } from "./telegram/chart-preview";
import { trace } from "@opentelemetry/api";
import { z } from "zod";
import { prepareImageArtifactDelivery } from "./image-artifact/delivery";
import {
  extractImageArtifactMarkdownReferences,
  stripImageArtifactMarkdownReferences,
} from "./image-artifact/markdown";
import { telegramRequest } from "./telegram-transport";
import { telegramSourceLink, telegramText } from "./telegram/text";
import { maximumWorkerCompletionImages } from "@agent/subagents/browser-agent/lib/completion";
import {
  claimTelegramTaskDelivery,
  confirmTelegramTaskDelivery,
  failTelegramTaskDelivery,
  getTelegramTaskAcknowledgementState,
  telegramTaskDeliveryParts,
} from "@db/services/telegram-task-delivery";
import { materializeResearchCapture } from "@db/services/personal-memory-captures";
import { processPersonalMemoryCapture } from "./process-personal-memory";
import { readTelegramPilotEnv } from "@shared/environment";
import { chatTaskResultBubbles } from "@shared/chat/deliveries";
import { splitKeySources } from "@shared/chat/reply-bubbles";
import type { AccessScope } from "@shared/identity/access-scope";

type Claim = NonNullable<Awaited<ReturnType<typeof claimTelegramTaskDelivery>>>;
type Delivery = "delivered" | "pending" | "uncertain" | "suppressed";

const accepted = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.int().positive() }),
});
const rejected = z.object({
  ok: z.literal(false),
  error_code: z.int(),
  parameters: z.object({ retry_after: z.int().nonnegative() }).optional(),
});

function physicalMessages(text: string) {
  let rest = text.trim();
  const chunks: string[] = [];
  while (rest.length > 4096) {
    let end = rest.lastIndexOf("\n", 4096);
    if (end <= 0) end = rest.lastIndexOf(" ", 4096);
    if (end <= 0) {
      end = 4096;
      // A Telegram request must never end in half a UTF-16 surrogate pair.
      if (
        rest.charCodeAt(end - 1) >= 0xd800 &&
        rest.charCodeAt(end - 1) <= 0xdbff
      )
        end--;
    }
    chunks.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function renderedParts(claim: Claim) {
  if (claim.phase === "ack") return physicalMessages(claim.acknowledgement);
  const text =
    claim.result ??
    (claim.status === "cancelled"
      ? "작업을 중지했어요."
      : "작업을 완료하지 못했어요.");
  const bubbles = chatTaskResultBubbles(text);
  if (claim.status === "completed" && claim.followUp)
    bubbles.push(claim.followUp);
  const files = new Set<string>();
  const messages = bubbles.flatMap((bubble) => {
    const references = extractImageArtifactMarkdownReferences(bubble);
    if (!references.length) return physicalMessages(bubble);
    const parts = physicalMessages(
      stripImageArtifactMarkdownReferences(bubble)
    );
    for (const reference of references) {
      if (
        files.has(reference.id) ||
        files.size >= maximumWorkerCompletionImages
      )
        continue;
      files.add(reference.id);
      parts.push(reference.markdown);
    }
    return parts;
  });
  const first = messages[0];
  if (
    claim.chartId &&
    first &&
    extractImageArtifactMarkdownReferences(first).some(
      (ref) => ref.markdown === first
    )
  )
    messages.unshift("차트 열기");
  return messages;
}

async function sendPart(claim: Claim, text: string) {
  const settings = readTelegramPilotEnv();
  const chart =
    claim.phase === "result" &&
    claim.status === "completed" &&
    claim.partIndex === 0
      ? (claim.chartId ?? undefined)
      : undefined;
  if (
    !settings.TELEGRAM_BOT_TOKEN ||
    (chart && !settings.TELEGRAM_MINI_APP_ORIGIN)
  ) {
    // No HTTP request was made. Another deployment can supply the configuration.
    return {
      disposition: "retry",
      retryAt: new Date(Date.now() + 60_000),
    } as const;
  }
  const routing = {
    chat_id: claim.chatId,
    ...(claim.topicId > 0 && { message_thread_id: claim.topicId }),
    reply_parameters: {
      message_id: claim.messageId,
      allow_sending_without_reply: false,
    },
    ...(chart && {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "차트 열기",
              web_app: {
                url: new URL(
                  `/telegram/chart/${chart}`,
                  settings.TELEGRAM_MINI_APP_ORIGIN
                ).href,
              },
            },
          ],
        ],
      },
    }),
  };
  const attachment =
    claim.phase === "result" &&
    claim.workerSessionId &&
    extractImageArtifactMarkdownReferences(text).some(
      (reference) => reference.markdown === text
    )
      ? await prepareImageArtifactDelivery(text, {
          scope: claim.scope,
          rootSessionId: claim.workerSessionId,
        })
      : null;
  const file = attachment?.files[0];
  let request: Promise<Response>;
  if (file) {
    const form = new FormData();
    form.set("chat_id", routing.chat_id);
    if (routing.message_thread_id)
      form.set("message_thread_id", String(routing.message_thread_id));
    form.set("reply_parameters", JSON.stringify(routing.reply_parameters));
    if (routing.reply_markup)
      form.set("reply_markup", JSON.stringify(routing.reply_markup));
    form.set(
      "document",
      new Blob([new Uint8Array(file.data)], { type: file.mimeType }),
      file.filename
    );
    request = postBrowserImage(
      telegramRequest,
      settings.TELEGRAM_BOT_TOKEN,
      form,
      AbortSignal.timeout(15_000)
    );
  } else {
    const caption = attachment ? "이미지 첨부를 불러오지 못했어요." : text;
    const linkPreview =
      claim.phase === "result" &&
      claim.result !== null &&
      splitKeySources(claim.result).sources.includes(caption);
    const chunks = linkPreview
      ? [telegramSourceLink(caption)]
      : telegramText(caption);
    // Frozen legacy segments can contain a Markdown table that expands when rendered.
    // Preserve the entire segment and its receipt index in that case.
    request = postTelegramText(
      telegramRequest,
      settings.TELEGRAM_BOT_TOKEN,
      {
        ...routing,
        ...(chunks.length === 1 ? chunks[0] : undefined),
        text: chunks.length === 1 ? (chunks[0]?.text ?? caption) : caption,
      },
      AbortSignal.timeout(15_000),
      chart,
      `task:${claim.taskId}:${String(claim.revision)}:preview`
    );
  }
  const response = await request.catch(() => null);
  const body = z
    .discriminatedUnion("ok", [accepted, rejected])
    .safeParse(await response?.json().catch(() => null)).data;
  if (response?.ok && body?.ok) return { id: body.result.message_id } as const;
  if (body?.ok === false && body.error_code === response?.status) {
    if (response.status === 429) {
      // The current part was explicitly rejected. Recovery never resends a confirmed prefix.
      const seconds = Math.max(1, body.parameters?.retry_after ?? 60);
      return {
        disposition: "retry",
        retryAt: new Date(Date.now() + seconds * 1000),
      } as const;
    }
    if (response.status >= 400 && response.status < 500)
      return { disposition: "suppressed" } as const;
  }
  // Telegram has no idempotency key for sendMessage. A lost response can hide success.
  return { disposition: "uncertain" } as const;
}

async function materializeConfirmedResult(claim: Claim) {
  if (
    claim.phase !== "result" ||
    claim.status !== "completed" ||
    !claim.workerSessionId
  )
    return;
  try {
    const capture = await materializeResearchCapture(claim.scope, {
      taskId: claim.taskId,
      taskRevision: claim.revision,
      workerSessionId: claim.workerSessionId,
    });
    if (capture) await processPersonalMemoryCapture(capture);
  } catch {
    // The memory backlog observes the same durable confirmed-result predicate.
    console.warn(
      "[personal-memory] confirmed Telegram research capture deferred",
      { taskId: claim.taskId }
    );
  }
}

async function deliver(
  scope: AccessScope,
  taskId: string,
  phase: "ack" | "result",
  revision?: number
): Promise<Delivery> {
  let claim = await claimTelegramTaskDelivery(scope, taskId, phase, revision);
  if (!claim && phase === "ack" && revision !== undefined) {
    return getTelegramTaskAcknowledgementState(scope, taskId, revision);
  }
  // oxlint-disable eslint/no-await-in-loop -- claim, send and confirm each physical part in chat order
  while (claim) {
    const parts = await telegramTaskDeliveryParts(claim, renderedParts(claim));
    const next = parts?.[claim.partIndex];
    if (!parts || !next) {
      await failTelegramTaskDelivery(claim, "suppressed");
      return "suppressed";
    }
    if (claim.partIndex > 0) await delay(1_000);
    const receipt = await sendPart(claim, next);
    if (receipt.disposition) {
      await failTelegramTaskDelivery(
        claim,
        receipt.disposition,
        receipt.retryAt
      );
      return receipt.disposition === "retry" ? "pending" : receipt.disposition;
    }
    const last = claim.partIndex === parts.length - 1;
    if (!(await confirmTelegramTaskDelivery(claim, receipt.id, last)))
      return "uncertain";
    if (last) {
      if (
        claim.phase === "result" &&
        claim.status === "completed" &&
        claim.comparisonImageId
      )
        startTelegramComparisonPhoto(claim.comparisonImageId);
      trace.getActiveSpan()?.addEvent("telegram.research.delivery.confirmed", {
        phase,
        parts: parts.length,
      });
      if (phase === "ack")
        await showTelegramTyping(claim.chatId, claim.topicId);
      await materializeConfirmedResult(claim);
      return "delivered";
    }
    claim = await claimTelegramTaskDelivery(
      scope,
      taskId,
      phase,
      claim.revision
    );
  }
  // oxlint-enable eslint/no-await-in-loop
  return "pending";
}

export async function deliverTelegramTaskAcknowledgement(
  scope: AccessScope,
  taskId: string,
  revision: number
) {
  const state = await deliver(scope, taskId, "ack", revision);
  if (state === "delivered") {
    // A fast worker may have finished while the final ACK receipt was still in
    // flight. Race its completion hook for the same exclusive result claim.
    try {
      await deliverTelegramTaskResult(scope, taskId);
    } catch {
      // The ACK is already committed. Recovery owns any remaining result work.
      console.warn("[telegram] research result delivery deferred after ACK", {
        taskId,
        revision,
      });
    }
  }
  return state;
}

export function deliverTelegramTaskResult(
  scope: AccessScope,
  taskId: string,
  revision?: number
) {
  return deliver(scope, taskId, "result", revision);
}
