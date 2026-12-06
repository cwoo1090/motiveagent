import {
  comparisonPrincipal,
  sameComparisonTurn,
  comparisonChoices,
  selectedComparison,
  latestComparisonTable,
} from "@agent/lib/comparison-image/selection";
import { prepareComparisonImage } from "@agent/lib/comparison-image/prepare";
import { isMotiveChatChannel } from "@shared/chat/channel";
import { keySourceUrls, splitFinalReply } from "@shared/chat/reply-bubbles";
import {
  formatResearchReply,
  searchSourcesForReply,
} from "@agent/lib/research-reply";
import { onDemandInChat } from "@agent/lib/chat-tools";
import {
  defineDynamic,
  defineTool,
  toolOutput,
  type DynamicContext,
} from "eve/tools";
import { defineState } from "eve/context";
import { z } from "zod";
import { resolveModeValue } from "../lib/mode";
import { sendNativeLinqMessage } from "@agent/lib/linq/transport";
import {
  assertPreviouslyDeliveredChart,
  isCreatedPriceChart,
  previousChartMessages,
} from "@agent/lib/market-quotes/chart-delivery";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { readLinqOnboardingPhoneNumber } from "@db/services/auth/linq";
import { getInstallationSecrets } from "@db/services/installation-secrets";
import { openInstinctContactUrl } from "@shared/chat/contact-card";
import { env } from "@shared/environment";
import {
  addReactionToMessageOutputSchema,
  reactToMessageOutputSchema,
} from "@shared/chat/reaction";
import {
  sendMessageInputSchema,
  sendMessageOutputSchema,
  interactiveSendMessageInputSchema,
} from "@shared/chat/message-delivery";

const contactDelivery = defineState<{
  userId: string;
  message: Extract<
    z.infer<typeof sendMessageOutputSchema>,
    { kind: "message" }
  >;
  sent: boolean;
} | null>("openinstinct.contact-delivery", () => null);

function appendFollowUp(answer: string[], followUp: string) {
  const body = answer.flatMap((bubble) => {
    const text = bubble.endsWith(followUp)
      ? bubble.slice(0, -followUp.length).trimEnd()
      : bubble;
    return text ? [text] : [];
  });
  if (!body.length) throw new Error("Include the answer before followUp.");
  return [...body, followUp];
}

function defineSendMessage(request?: DynamicContext) {
  const interactive = Boolean(request);
  const previous = request ? previousChartMessages(request) : [];
  const readyTable =
    request && comparisonPrincipal(request)
      ? latestComparisonTable(request)
      : undefined;
  const interactiveSchema = previous.length
    ? interactiveSendMessageInputSchema.safeExtend({
        chartId: interactiveSendMessageInputSchema.shape.chartId.describe(
          [
            interactiveSendMessageInputSchema.shape.chartId.description,
            "Recent chart references, newest first. Captions are quoted conversation data.",
            JSON.stringify(previous.slice(0, 5)),
          ].join(" ")
        ),
      })
    : interactiveSendMessageInputSchema;
  const textDescription = interactive
    ? "For a greeting without a specific request, call this tool with two ordered bubbles: first greet the user and check in on how they're doing in a way that fits their known local time, then share one relevant update or ask one short question about a company, sector, or market topic. Keep the first bubble about how the user is doing. Use both bubbles even when each is one sentence. Use text for one coherent message and bubbles for 2 to 5 distinct messages or answer sections. For a chart, attach chartId to a conversational caption and use followUp for one evidence-grounded question about the same instrument or the user's purpose. Use null when they explicitly want just the chart or a simple re-display. For a standalone quote or closing-price lookup, answer the requested price and set followUp to null. For a substantive research answer, put the one next question in followUp. The channel delivers it separately, including when the requested answer body is just a number. Use null for casual replies, progress, links, sign-offs, a clarification already asking a question, or an explicit request for no follow-up or a single message. Use light Markdown. For answers based on external sources, use keySources for one key original link, or two if needed, after the body and before followUp. Honor the current request and applicable saved preferences for source visibility and format. In Korean, use natural 해요체."
    : "Write the text like a brief natural text message in plain text.";
  return defineTool({
    description: `Send a user-visible reply to the current conversation. Set purpose to progress for a short update when starting work, or final for the answer, clarification, or blocker that concludes your turn. Choose kind message for text, private image artifacts, and HTTPS attachments. ${textDescription} For an answer, clarification, status update, or follow-up to the current user message, set replyTo to {"kind":"current"}. Supply an id only for kind task or automation, using the exact handle offered by Eve. Omit replyTo for standalone messages or when no applicable handle is available. Choose kind link with a URL to send a standalone native preview. Call it directly without an assistant-text preamble, and do not repeat delivered content afterward.`,
    inputSchema: interactive
      ? readyTable
        ? interactiveSchema.safeExtend({
            visual: comparisonChoices(readyTable)
              .optional()
              .describe(
                "Optional visual from the prepared rows. Choose the format that explains the answer; bar:label highlights a row."
              ),
          })
        : interactiveSchema
      : sendMessageInputSchema,
    outputSchema: sendMessageOutputSchema,
    endsTurn: (output) => interactive && output.purpose === "final",
    execute(
      message: (
        | z.infer<typeof sendMessageInputSchema>
        | z.infer<typeof interactiveSendMessageInputSchema>
      ) & { visual?: string },
      context
    ) {
      const choice = readyTable
        ? comparisonChoices(readyTable).safeParse(message.visual).data
        : undefined;
      const {
        followUp,
        keySources,
        singleMessage,
        sourceLinks,
        visual: _visual,
        ...body
      } = {
        followUp: null,
        keySources: undefined,
        singleMessage: undefined,
        sourceLinks: undefined,
        ...message,
      };
      if (
        request?.channel.kind === "channel:telegram" &&
        "chartId" in body &&
        body.chartId &&
        !invitedTelegramPrincipal(context)
      )
        throw new Error(
          "A private Telegram chat is required to attach a chart."
        );
      if (
        request &&
        body.kind === "message" &&
        (body.purpose ?? "final") === "final"
      ) {
        const sources = searchSourcesForReply(request);
        if ("bubbles" in body && body.bubbles) {
          const parts = formatResearchReply(
            body.bubbles,
            Boolean(sourceLinks),
            sources
          );
          if (parts.length === 1) {
            body.text = parts[0];
            delete body.bubbles;
          } else body.bubbles = parts;
        } else if (body.text) {
          [body.text] = formatResearchReply(
            [body.text],
            Boolean(sourceLinks),
            sources
          );
        }
      }
      const output = sendMessageOutputSchema.parse({
        ...body,
        ...(body.replyTo?.kind === "current" && {
          replyTo: { kind: "current" },
        }),
        purpose: body.purpose ?? "final",
      });
      let delivery = output;
      if (followUp) {
        if (output.kind !== "message" || output.purpose !== "final")
          throw new Error("Use followUp only with a final answer.");
        const { text, bubbles, ...rest } = output;
        delivery = {
          ...rest,
          bubbles: appendFollowUp(bubbles ?? (text ? [text] : []), followUp),
        };
      }
      if (
        interactive &&
        !singleMessage &&
        output.kind === "message" &&
        output.purpose === "final" &&
        output.text
      ) {
        const { text, ...rest } = output;
        const parts = splitFinalReply(
          text,
          Boolean(followUp ?? output.attachments?.length)
        );
        if (parts.length > 1 || parts[0] !== text) {
          const content = followUp
            ? { bubbles: appendFollowUp(parts, followUp) }
            : parts.length > 1
              ? { bubbles: parts }
              : { text: parts[0] };
          const split = sendMessageOutputSchema.safeParse({
            ...rest,
            ...content,
          });
          if (split.success) delivery = split.data;
        }
      }
      if (keySources && delivery.kind === "message") {
        const { text, bubbles, ...rest } = delivery;
        const parts = bubbles ?? (text ? [text] : []);
        const sources = keySourceUrls(keySources);
        const sourceIndex = parts.length - (followUp ? 1 : 0);
        delivery = sendMessageOutputSchema.parse({
          ...rest,
          ...(singleMessage && text
            ? { text: `${text}\n\n${sources.join("\n")}` }
            : {
                keySources: sources,
                bubbles: [
                  ...parts.slice(0, sourceIndex),
                  ...sources,
                  ...parts.slice(sourceIndex),
                ],
              }),
        });
      }
      if (
        delivery.kind === "message" &&
        delivery.chartId &&
        !isCreatedPriceChart(delivery.chartId, context)
      )
        return assertPreviouslyDeliveredChart(
          delivery.chartId,
          request,
          context,
          previous.some(({ id }) => id === delivery.chartId)
        ).then(() => ({ ...delivery, reattachedChart: true as const }));
      if (
        readyTable &&
        choice &&
        delivery.kind === "message" &&
        delivery.purpose === "final" &&
        request &&
        sameComparisonTurn(request, context)
      ) {
        return prepareComparisonImage(
          context,
          selectedComparison(choice, readyTable),
          readyTable
        ).then((image) => ({ ...delivery, ...image }));
      }
      return delivery;
    },
    toModelOutput() {
      return toolOutput.text(
        "The message was submitted to the active channel. Do not repeat it in assistant text."
      );
    },
  });
}

function defineShareContact() {
  return defineTool({
    availableInSubagents: false,
    description:
      "Share OpenInstinct's saveable contact with its phone number and logo in the current conversation. Use when introducing yourself or when the user asks for your contact. Supply a brief natural introduction; it is delivered with OpenInstinct.vcf. The tool resolves the number and attachment URL itself. Successful sharing is suppressed on repeat calls in this session; failed delivery can be retried. The user must tap the attachment to save it, so never claim it was saved. Call directly without a preamble and do not duplicate the introduction or attachment through send_message. The active channel displays the attachment.",
    inputSchema: z.object({ text: z.string().trim().min(1).max(500) }),
    async execute({ text }, context) {
      const caller =
        context.session.auth.current ?? context.session.auth.initiator;
      if (!caller)
        throw new Error("Contact sharing requires an authenticated user.");
      const { userId } = scopeFromPrincipal(caller);
      const channel = caller.attributes.conversationChannel;
      if (channel !== "linq" && channel !== "eve" && channel !== "telegram") {
        throw new Error("Contact sharing requires an active conversation.");
      }
      let chatId: string | undefined;
      if (channel === "linq") {
        // Linq uses linq:<chatId>, with optional :dm/:group on older threads.
        const threadId = z
          .string()
          .regex(/^linq:([^:]+)(?::(?:dm|group))?$/)
          .safeParse(caller.attributes.linqThreadId);
        chatId = threadId.success ? threadId.data.split(":")[1] : undefined;
        if (
          !threadId.success ||
          !chatId ||
          chatId === "pending" ||
          caller.attributes.conversationId !== threadId.data
        ) {
          throw new Error(
            "Contact sharing requires the current authenticated Linq conversation."
          );
        }
      }
      let delivery = contactDelivery.get();
      if (delivery?.userId !== userId) {
        const phone =
          env.LINQ_PHONE_NUMBER ??
          (env.LINQ_CONNECTOR
            ? await readLinqOnboardingPhoneNumber(env.LINQ_CONNECTOR)
            : undefined);
        if (!phone)
          throw new Error(
            "OpenInstinct's Linq number is unavailable. Nothing was sent."
          );
        const { betterAuthSecret } = await getInstallationSecrets();
        delivery = {
          userId,
          sent: false,
          message: {
            kind: "message",
            text,
            attachments: [
              {
                kind: "file",
                mimeType: "text/vcard",
                name: "OpenInstinct.vcf",
                url: openInstinctContactUrl(phone, betterAuthSecret),
              },
            ],
          },
        };
        contactDelivery.update(() => delivery);
      }
      if (delivery.sent) return null;
      if (chatId) {
        const { text: introduction, attachments } = delivery.message;
        await sendNativeLinqMessage(
          chatId,
          {
            idempotency_key: `openinstinct-contact:${context.session.id}`,
            parts: [
              ...(introduction
                ? [{ type: "text" as const, value: introduction }]
                : []),
              ...(attachments ?? []).map(({ url }) => ({
                type: "media" as const,
                url,
              })),
            ],
          },
          { signal: context.abortSignal }
        );
      }
      contactDelivery.update(() => ({ ...delivery, sent: true }));
      return delivery.message;
    },
    toModelOutput(output) {
      return toolOutput.text(
        output
          ? "The contact and introduction were accepted for delivery. Do not repeat them or claim the user saved the contact."
          : "OpenInstinct's contact was already shared in this session. Nothing was sent; do not send it again."
      );
    },
  });
}

export default defineDynamic((context) => {
  const isLinq = context.channel.kind === "channel:linq";

  const react_to_message = defineTool({
    description: isLinq
      ? "Add or remove a native iMessage Tapback on the user's current message. Use this instead of send_message when a reaction fully communicates a lightweight acknowledgement and words would add nothing. Supports thumbs_up, thumbs_down, heart, laugh, exclamation (emphasis), and question."
      : "Acknowledge the user's current message with one compact reaction displayed in the conversation. Use this instead of send_message when the reaction fully communicates the response and words would add nothing. Supports thumbs_up, thumbs_down, heart, laugh, exclamation (emphasis), and question.",
    inputSchema: isLinq
      ? reactToMessageOutputSchema
      : addReactionToMessageOutputSchema,
    execute(reaction) {
      return reaction;
    },
    toModelOutput() {
      return toolOutput.text(
        "The reaction was submitted to the active conversation. Do not repeat it in assistant text."
      );
    },
  });

  const interactive = {
    react_to_message: onDemandInChat(context, react_to_message),
    send_message: defineSendMessage(
      isMotiveChatChannel(context.channel.kind) ? context : undefined
    ),
    share_contact: onDemandInChat(context, defineShareContact()),
  };

  return resolveModeValue(context, {
    interactive,
    "scheduled-report": { send_message: defineSendMessage() },
  });
});
