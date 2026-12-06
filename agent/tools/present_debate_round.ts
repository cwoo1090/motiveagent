import { setTimeout as delay } from "node:timers/promises";
import {
  defineDynamic,
  defineTool,
  toolOutput,
  type DynamicToolResult,
} from "eve/tools";
import { z } from "zod";
import { calls } from "eve/events";
import {
  classifyInterviewRelease,
  preferInterviewReleases,
} from "@agent/lib/management-interview/releases";
import { debateEvidence } from "@agent/lib/telegram/debate/evidence";
import { reviewDebateDraft } from "@agent/lib/telegram/debate/review";
import { deliveredText } from "@agent/lib/content-text";
import { searchPublicSources } from "./exa_search";
import {
  exactMarketLabels,
  resolveMarketInstrument,
} from "@shared/market-instruments/catalog";
import { webEvidence } from "@agent/lib/web-evidence";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import {
  formatDebateClosing,
  spaceDebateSpeech,
  debateReadingTime,
  skipsDebateQuestion,
  debateDeliveryReceipt,
  debateClosingSchema,
  hasDebateSourceRead,
  selectedDebateInvestors,
} from "@agent/lib/telegram/investor-debate";
import { telegramText, telegramSourceLink } from "@agent/lib/telegram/text";
import { fetchTelegram } from "@agent/lib/telegram-transport";
import { env, readTelegramPilotEnv } from "@shared/environment";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import {
  deliverTelegramOnce,
  TelegramDeliveryRejected,
} from "@db/services/telegram-deliveries";
import {
  prepareDebateBatch,
  readDebateProgress,
  debateRevisionIsCurrent,
  isDebateInvitation,
  sendDebateBubble,
  SupersededDebate,
} from "@db/services/telegram-debates";

const argument = z.strictObject({
  text: z
    .string()
    .trim()
    .min(1)
    .max(600)
    .describe(
      "Lead with one spoken claim or rebuttal in Korean. Separate ideas with a blank line."
    ),
  points: z
    .array(z.string().trim().min(1).max(200))
    .min(2)
    .max(3)
    .optional()
    .describe(
      "Separate additional evidence or contrasting conditions into bullets when useful."
    ),
  reply: z
    .string()
    .trim()
    .min(1)
    .max(220)
    .optional()
    .describe(
      "A short implication or challenge, shown in a separate paragraph."
    ),
});
const speech = argument.extend({
  speaker: z.enum(["first", "second", "moderator"]),
});
const unavailable = z.strictObject({
  kind: z.literal("unavailable"),
  reason: z.string().trim().min(1).max(500),
});
const round = z.strictObject({
  kind: z.literal("round"),

  topic: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\n\r]+$/u)
    .describe(
      "Short Korean issue title. Use a noun phrase or neutral thesis, without addressing a person."
    ),
  lead: z
    .enum(["first", "second"])
    .describe("Which investor speaks first in each exchange."),
  openingPoints: z
    .array(z.string().trim().min(1).max(200))
    .min(2)
    .max(3)
    .describe(
      "Two distinct facts or labeled assumptions supporting the opening claim. Identify the report and period in the evidence. For earnings use figures from the same dated release. Use its fiscal quarter; give a publication date only when verified for that document. Rendered as bullets under their first speech."
    ),
  exchanges: z
    .array(z.strictObject({ lead: argument, response: argument }))
    .min(2)
    .max(5)
    .describe(
      "Two or more exchanges on the same premise. When a speaker infers an outcome, say what evidence supports the link or frame it as conditional. The very next opponent tests that link before moving on. Preserve explicitly supported claims."
    ),
  listenerQuestion: z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/[?？]$/u)
    .describe(
      "A specific question to the listener about the two positions that just diverged. Never address an investor here."
    ),
});
const aside = z.strictObject({ kind: z.literal("aside"), answer: speech });
const closing = z.strictObject({
  kind: z.literal("closing"),
  moderatorClosing: debateClosingSchema,
  keySources: z.array(z.httpUrl()).max(2),
});
const action = z.discriminatedUnion("kind", [
  round,
  aside,
  closing,
  unavailable,
]);
const receipt = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.int().positive() }),
});

async function postSpeech(
  chatId: string,
  topicId: number,
  bubble: string,
  token: string,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const [message, extra] = z.httpUrl().safeParse(bubble).success
    ? [telegramSourceLink(bubble)]
    : telegramText(bubble);
  if (extra)
    throw new TelegramDeliveryRejected(
      "Keep each debate bubble within one Telegram message."
    );
  const response = await fetchTelegram(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        ...(topicId && { message_thread_id: topicId }),
        ...message,
      }),
      signal: AbortSignal.timeout(15_000),
    }
  );
  if (!response.ok && response.status >= 400 && response.status < 500)
    throw new TelegramDeliveryRejected(
      `Telegram declined the debate message (${String(response.status)}).`
    );
  if (!response.ok)
    throw new Error("Telegram did not confirm the debate message.");
  return String(receipt.parse(await response.json()).result.message_id);
}

const readSources = defineTool({
  availableInSubagents: false,
  description:
    "Find original issuer releases, filings or project announcements relevant to the opening debate and open candidate pages in parallel. Choose a targeted query in the issuer's language.",
  inputSchema: z.strictObject({
    query: z.string().trim().min(1).max(500),
    focus: z.string().trim().min(1).max(400),
  }),
  async execute({ query, focus }, ctx) {
    const labels = exactMarketLabels(query);
    const instrument = labels
      ? resolveMarketInstrument(labels[0] ?? query)
      : undefined;
    const year = new Date().getUTCFullYear();
    const searchQuery =
      instrument?.status === "resolved"
        ? instrument.market === "KR"
          ? `${instrument.name} ${String(year)} 최근 분기 실적 발표 매출 영업이익 기업 공시`
          : `${labels?.[2] ?? instrument.symbol} reports revenue for latest fiscal quarter ended ${String(year)} announces financial results fiscal quarterly earnings release`
        : `${query} latest original company announcement or regulatory filing`;
    const readFocus = labels
      ? `${focus} revenue growth segment operating income gross margin outlook quarter 비교 기간`
      : focus;
    const found = await searchPublicSources.execute(
      { query: searchQuery.slice(0, 500), focus: readFocus.slice(0, 400) },
      ctx
    );
    const pages =
      z
        .object({ results: z.array(z.object({ url: z.httpUrl() })) })
        .safeParse(found).data?.results ?? [];
    const urls = [
      ...new Set(
        pages.map((p) => p.url).filter((url) => url.startsWith("https://"))
      ),
    ].slice(0, 4);
    if (!urls.length || !env.EXA_API_KEY) return { pages: [] };
    // Read the documents themselves in one batch. Raw PDF bytes and HTML
    // challenge pages must never unlock a sourced round.
    try {
      const response = await fetch("https://api.exa.ai/contents", {
        method: "POST",
        headers: {
          "x-api-key": env.EXA_API_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({ urls, text: { maxCharacters: 32000 } }),
        signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(9000)]),
      });
      if (!response.ok) return { pages: [] };
      const batch = z
        .object({ results: z.array(z.unknown()) })
        .safeParse(await response.json()).data;
      const pageSchema = z.object({
        url: z.httpUrl(),
        title: z.string().nullish(),
        text: z.string().trim().min(60),
      });
      const documents = (batch?.results ?? []).flatMap((result) => {
        const page = pageSchema.safeParse(result).data;
        if (
          !page ||
          !urls.includes(page.url) ||
          /^%PDF-|^access denied\b|^just a moment\b/iu.test(page.text) ||
          page.text.includes("\u0000")
        )
          return [];
        const { excerpts } = webEvidence(
          {
            url: page.url,
            content: page.text,
            truncated: page.text.length >= 32000,
            contentType: "text/plain",
          },
          readFocus
        );
        const title = page.title ?? "";
        const release = labels
          ? classifyInterviewRelease({
              url: page.url,
              title,
              content: page.text,
            })
          : undefined;
        return excerpts.length
          ? [{ url: page.url, title, excerpts: excerpts.slice(0, 3), release }]
          : [];
      });
      return {
        pages: labels
          ? preferInterviewReleases(
              documents,
              new Date().toISOString().slice(0, 10)
            )
          : documents,
      };
    } catch {
      ctx.abortSignal.throwIfAborted();
      return { pages: [] };
    }
  },
});

export default defineDynamic(async (context): Promise<DynamicToolResult> => {
  const actor = invitedTelegramPrincipal(context);
  const revision = Number(actor?.attributes.telegramDebateRevision);
  const pair = selectedDebateInvestors(
    z.string().safeParse(actor?.attributes.telegramDebateSelection).data
  );
  if (
    !actor ||
    !pair ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !context.turn
  )
    return null;
  const chatId = actor.principalId.slice("telegram:".length);
  const topicId = Number(actor.attributes.telegramTopicId ?? 0);
  const address = {
    ...scopeFromPrincipal(actor),
    topicId,
    conversationStart: Number(actor.attributes.telegramConversationStart ?? 0),
  };
  const sourceRead = hasDebateSourceRead(context.view);
  const progress = await readDebateProgress(address);
  if (!progress) return null;
  const preparing = !sourceRead && progress.round === 0;
  const listenerText = deliveredText(context.turn.input);
  const newInput = progress.round > 0 && progress.draftRevision !== revision;
  const invited =
    !progress.remaining.length && isDebateInvitation(progress.spoken.at(-1));
  if (invited && !newInput) return null;
  const skip = invited && skipsDebateQuestion(listenerText);
  const interrupted = newInput && !skip;
  const nextNumber =
    progress.round > 0 && (progress.remaining.length || interrupted)
      ? progress.round
      : progress.round + 1;
  const attempted = calls(context.view, {
    kind: "tool",
    turnId: context.turn.id,
  }).some(
    (c) =>
      [
        "read_debate_sources",
        "web_fetch",
        "read_filing",
        "search_filings",
      ].includes(c.name) && c.outcome
  );
  if (preparing && !attempted)
    return env.EXA_API_KEY ? { read_debate_sources: readSources } : null;
  const names = {
    first: pair.first.name,
    second: pair.second.name,
    moderator: "사회자",
  };
  const line = (s: z.output<typeof speech>, points?: string[]) => {
    const name = names[s.speaker];
    const heading = new RegExp(
      `^(?:\\*\\*)?${name}(?:\\*\\*)?(?:[ \\t]*[:：][ \\t]*|[ \\t]*\\r?\\n+)\\s*`,
      "u"
    );
    return [
      `**${name}**\n\n${s.text.replace(heading, "")}`,
      (points ?? s.points)
        ?.map((p) => `- ${p.replace(/^[-•]\s*/u, "")}`)
        .join("\n"),
      s.reply,
    ]
      .filter(Boolean)
      .join("\n\n");
  };
  const requestsClose =
    /(?:마무리|종료|그만|끝내|wrap (?:it )?up|end the debate)/iu.test(
      listenerText
    );
  const asksForAside =
    /(?:무슨 뜻|무슨 의미|무엇의 약자|용어|한 문장|계산만|몇 (?:배|퍼센트|달러|원)|그대로 이어|what does .+ mean|stand for|define |resume the)/iu.test(
      listenerText
    );
  // An argument changes the unheard script. Only a short clarification may
  // resume it verbatim; a question mark alone is not evidence of an aside.
  const inputAction = preparing
    ? unavailable
    : interrupted && requestsClose
      ? closing
      : interrupted &&
          (!asksForAside ||
            /반박|동의하지|disagree|counterargument/iu.test(listenerText))
        ? round
        : !interrupted && progress.round < 2
          ? round
          : action;
  const present = defineTool({
    availableInSubagents: false,
    description: `${skip ? "The listener explicitly skipped their invitation. Advance to the next issue without answering the word continue." : invited && newInput ? "The listener answered the moderator. Engage with their actual position first, then let the other investor respond." : ""} Present ONE live investor debate round in Korean. first = ${names.first}, second = ${names.second}. Plan one issue as a sustained back-and-forth. The server numbers each round and retains the spoken prefix after a rebuttal; answer the listener in the very first speech. An aside answers a factual interruption then resumes the saved lines. Choose the next issue only after the delivery receipt. Use closing with source links when finished; use unavailable only for a genuine blocker.`,
    inputSchema: z.strictObject({ action: inputAction }),
    outputSchema: debateDeliveryReceipt,
    toModelOutput(result) {
      return toolOutput.json({
        status: result.status,
        round: result.round,
        heard: result.delivered,
        next:
          result.status === "round_delivered"
            ? result.round === 1
              ? "Advance to a different unresolved issue only after the audience invitation has been answered or skipped."
              : "This exchange is complete. Close with sources when the central investment question has been explored. Continue only for a materially different unresolved issue."
            : result.status === "awaiting_listener"
              ? "The question has been delivered. Wait for the listener."
              : "Delivery ended.",
      });
    },
    endsTurn: (output) => output.status !== "round_delivered",
    async execute({ action: part }, ctx) {
      const delivered: string[] = [];
      const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("Telegram is unavailable.");
      if (
        part.kind === "round" &&
        [names.first, names.second].some(
          (name) =>
            part.topic.startsWith(name + "님") ||
            part.topic.startsWith(name + ",")
        )
      )
        throw new Error(
          "Use a short issue title; move any direct address into the speech."
        );
      const lines =
        part.kind === "round"
          ? part.exchanges.flatMap((exchange, index) => [
              line(
                { speaker: part.lead, ...exchange.lead },
                index === 0 ? part.openingPoints : undefined
              ),
              line({
                speaker: part.lead === "first" ? "second" : "first",
                ...exchange.response,
              }),
            ])
          : part.kind === "aside"
            ? [line(part.answer)]
            : part.kind === "closing"
              ? [
                  ...new Set(part.keySources),
                  formatDebateClosing(part.moderatorClosing),
                ]
              : [part.reason];
      const current = await readDebateProgress(address);
      if (!current || current.closed || current.revision !== revision)
        return { status: "superseded" as const, delivered };

      let topic = part.kind === "round" ? part.topic : undefined;
      let listenerQuestion =
        part.kind === "round" ? part.listenerQuestion : undefined;
      let checkedLines = lines;
      let kind = part.kind;
      // A queued aside resumes the already checked tail. Replaying a tool call
      // must also keep the originally checked wording and its receipt keys.
      const resumesDraft = current.callId === ctx.callId;
      if (part.kind !== "unavailable" && !resumesDraft) {
        const originals =
          part.kind === "round"
            ? [part.topic, ...lines, part.listenerQuestion]
            : lines;
        try {
          const evidence = await debateEvidence(
            ctx.session.id,
            ctx.abortSignal
          );
          const checked = await reviewDebateDraft(
            context.model.id,
            {
              kind: part.kind,
              texts: originals,
              listener: listenerText,
              interrupted,
              heard: current.spoken,
            },
            evidence,
            ctx.abortSignal
          );
          if (part.kind === "round") {
            topic = round.shape.topic.parse(checked[0]);
            listenerQuestion = round.shape.listenerQuestion.parse(
              checked.at(-1)
            );
            checkedLines = checked.slice(1, -1);
          } else checkedLines = checked;
        } catch (error) {
          ctx.abortSignal.throwIfAborted();
          // No part of the unchecked draft has been published.
          console.warn("[telegram] Could not complete debate source review.", {
            error: error instanceof Error ? error.name : "unknown",
          });
          kind = "unavailable";
          topic = undefined;
          listenerQuestion = undefined;
          checkedLines = [
            "지금은 발언과 근거 자료를 대조하는 검토를 마치지 못해 토론을 마쳤어요.",
          ];
        }
      }
      const batch = await prepareDebateBatch(address, revision, ctx.callId, {
        kind,
        sourceRead: kind === "round" && sourceRead,
        number: kind === "round" ? nextNumber : undefined,
        lines:
          kind === "round" || kind === "aside"
            ? checkedLines.map(spaceDebateSpeech)
            : checkedLines,
        topic,
        listenerQuestion,
      });
      if (!batch?.callId) return { status: "superseded" as const, delivered };
      const draftId = batch.callId;
      // Each receipt covers one physical Telegram post. The row lock serializes
      // that post with input admission, but is never held during reading time.
      async function waitForReader(previous: string) {
        const deadline = Date.now() + debateReadingTime(previous);
        // Never hold a row lock during the reading interval. An incoming
        // rebuttal can take the floor without waiting out a long speech.
        /* oxlint-disable eslint/no-await-in-loop -- Check for intervening input between short sleeps. */
        while (Date.now() < deadline) {
          await delay(Math.min(1500, deadline - Date.now()), undefined, {
            signal: ctx.abortSignal,
          });
          if (!(await debateRevisionIsCurrent(address, revision))) return false;
        }
        /* oxlint-enable eslint/no-await-in-loop */
        return true;
      }
      /* oxlint-disable eslint/no-await-in-loop -- Speech order and the listener's latest revision are checked for every post. */
      for (const [index, text] of batch.remaining.entries()) {
        if (index && !(await waitForReader(batch.remaining[index - 1] ?? "")))
          return { status: "superseded" as const, delivered };
        const [authorized, boundary] = await Promise.all([
          isInvitedTelegramUser(chatId),
          telegramConversationForMessage(address, topicId),
        ]);
        if (!authorized || (boundary ?? 0) !== address.conversationStart)
          return { status: "superseded" as const, delivered };
        const count = batch.remaining.length - index;
        try {
          await deliverTelegramOnce(
            chatId,
            `debate:${ctx.session.id}:${draftId}:${String(count)}`,
            () =>
              sendDebateBubble(address, revision, draftId, count, (bubble) =>
                postSpeech(chatId, topicId, bubble, token, ctx.abortSignal)
              )
          );
          delivered.push(text);
        } catch (error) {
          if (error instanceof SupersededDebate)
            return { status: "superseded" as const, delivered };
          throw error;
        }
      }
      /* oxlint-enable eslint/no-await-in-loop */
      const lastSpeech = batch.remaining.at(-1) ?? batch.spoken.at(-1);
      const waiting = isDebateInvitation(lastSpeech);
      if (
        !waiting &&
        !batch.ending &&
        lastSpeech &&
        !(await waitForReader(lastSpeech))
      )
        return { status: "superseded" as const, delivered };
      return {
        status: batch.ending
          ? ("closed" as const)
          : waiting
            ? ("awaiting_listener" as const)
            : ("round_delivered" as const),
        round: batch.round,
        delivered,
      };
    },
  });
  return env.EXA_API_KEY
    ? { read_debate_sources: readSources, present_debate_round: present }
    : { present_debate_round: present };
});
