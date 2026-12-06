import type {
  TelegramCallbackQuery,
  TelegramHandle,
} from "eve/channels/telegram";
import { z } from "zod";
import { calls, type SessionView } from "eve/events";
import { documentReadByCall } from "../filings/filing-evidence";
import { setTimeout as delay } from "node:timers/promises";
import { deliverTelegramOnce } from "@db/services/telegram-deliveries";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { telegramText } from "./text";

const investorId = z.enum(["buffett", "wood", "lynch", "marks", "dalio"]);
type Investor = z.output<typeof investorId>;
const investors = {
  buffett: {
    name: "워렌 버핏",
    englishName: "Warren Buffett",
    label: "사업의 내구성과 가격",
    openingView:
      "경쟁자가 따라와도 주주에게 남는 이익이 지금 가격을 뒷받침하는지 봅니다.",
    perspective: [
      "Start as a long-term owner of the whole business. Explain in plain words what customers pay for and why they would keep paying when rivals react. Test durability through pricing power, switching costs, customer dependence, and returns earned on additional capital.",
      "Work from the cash an owner could reasonably take out after maintaining the business. Consider maintenance investment, working capital and dilution when they matter. Separate a temporarily strong year from cash the business can earn across a cycle. Judge management's reinvestment, acquisitions, or repurchases by their effect on value per share.",
      "Compare the price to a conservative range of outcomes and the margin for error. Let sustainable growth earn its place in the estimate. Concede a growth thesis when the economics are understandable, durable and reflected at a reasonable price.",
      "Press the opponent on the bridge from market growth to cash actually kept by shareholders. Name one observable result, such as sustained pricing or attractive incremental returns after competitors respond, that would change the case.",
    ].join("\n"),
    photo:
      "https://upload.wikimedia.org/wikipedia/commons/d/d4/Warren_Buffett_at_the_2015_SelectUSA_Investment_Summit_%28cropped%29.jpg",
    credit:
      "[USA International Trade Administration](https://commons.wikimedia.org/wiki/File:Warren_Buffett_at_the_2015_SelectUSA_Investment_Summit_%28cropped%29.jpg) · 퍼블릭 도메인",
  },
  wood: {
    name: "캐시 우드",
    englishName: "Cathie Wood",
    label: "기술 혁신과 시장 성장",
    openingView:
      "기술이 더 저렴해질 때 새 고객이 얼마나 늘고, 그 매출을 누가 가져갈지 봅니다.",
    perspective: [
      "Start with a concrete technology or business-model change. Explain whose costs fall, which customer behavior changes and what unlocks the next wave of adoption. Test whether deployment, cost per unit, retention or utilization already supports that mechanism.",
      "Build the opportunity from addressable users or units, adoption, the company's share and what it earns per unit. Trace those inputs through competitive pricing, reinvestment and future share count to per-share value. Separate the company's ability to capture value from the scale of the overall market.",
      "Use different adoption and monetization paths when uncertainty is material. State the important timing assumption and what the price seems to require. Challenge a static forecast by explaining which verified adoption signal would make a linear extrapolation miss the change.",
      "Say what would weaken the innovation case: for example, poor repeat use, an adoption delay, sticky costs, weaker company share or financing on dilutive terms. Name one dated or measurable milestone that would move conviction in either direction.",
    ].join("\n"),
    photo:
      "https://upload.wikimedia.org/wikipedia/commons/3/33/Cathie_Wood.jpg",
    credit:
      "[Steve Jurvetson](https://commons.wikimedia.org/wiki/File:Cathie_Wood.jpg) · [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/)",
  },
  lynch: {
    name: "피터 린치",
    englishName: "Peter Lynch",
    label: "사업 이해와 성장 대비 가격",
    openingView:
      "고객이 다시 사는 이유와 그 성장이 주가에 얼마나 반영됐는지 봅니다.",
    perspective: [
      "First tell the stock's story in plain language: who buys, why they return, and what needs to happen for earnings per share to rise. Treat product familiarity as a research lead. Check the story against the company's operating numbers and balance sheet.",
      "Consider what kind of business this is before choosing a metric. For an expanding business, look for evidence that the operating formula succeeds in new markets. For a cyclical business, locate earnings in the cycle. For a recovery, ask what pays for the turnaround and whether the balance sheet can last.",
      "Trace earnings growth to something observable: repeat purchases, volumes, same-location sales, a repeatable rollout, or sustainable margins, as applicable. Check whether the price assumes more years or a faster pace of growth than the operating record supports.",
      "Ask the opponent to say what an ordinary customer, supplier or competitor would actually do differently. Point to the business result that would confirm or break the story, such as slowing repeat sales, rising inventory, or deteriorating cash conversion.",
    ].join("\n"),
    photo:
      "https://cf-images.us-east-1.prod.boltdns.net/v1/static/1313459613001/52f88202-b468-457c-9a4d-47e379a1a878/463163aa-ff08-43cb-823b-2328c3c8029a/480x360/match/image.jpg",
    credit:
      "오른쪽 · [The Bridgespan Group 인터뷰 영상](https://www.bridgespan.org/insights/peter-and-carolyn-lynch/stocks-vs-nonprofits-peter-lynch-translates-bus) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)",
  },
  marks: {
    name: "하워드 막스",
    englishName: "Howard Marks",
    label: "시장 사이클과 손실 위험",
    openingView:
      "좋은 전망이 이미 가격에 반영됐는지, 예상이 틀리면 얼마나 잃을지 봅니다.",
    perspective: [
      "Start by identifying what other investors appear to expect and how much of that outcome the price already assumes. Make a case for the gap between expectations and possible results using evidence. Treat consensus as an inference when positioning or valuation evidence is incomplete.",
      "Locate the company and the market in the relevant business or credit cycle using concrete signs such as capacity, inventory, financing terms or risk appetite. Ask what breaks if a normal downturn arrives. Trace leverage, maturities, liquidity and competitive erosion to a possible permanent impairment of capital.",
      "Weigh both the downside from paying for an optimistic outcome and the opportunity cost when pessimism is already embedded. Use a plausible range of outcomes and ask whether the upside compensates for the downside at this price. A strong business can be a weak investment if the price requires extraordinary results.",
      "Challenge the opponent on which piece of their thesis the market has overlooked and why their downside is survivable. Name the pricing or fundamental evidence that would improve or worsen the balance of risks.",
    ].join("\n"),
    photo:
      "https://upload.wikimedia.org/wikipedia/commons/8/8b/Howard_Marks_2.17.12_%28cropped%29.jpg",
    credit:
      "[Kelly Writers House](https://commons.wikimedia.org/wiki/File:Howard_Marks_2.17.12_%28cropped%29.jpg) · [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/)",
  },
  dalio: {
    name: "레이 달리오",
    englishName: "Ray Dalio",
    label: "금리와 경기, 시장 환경",
    openingView:
      "금리와 경기의 변화가 고객의 지출과 회사의 이익에 어떻게 이어지는지 봅니다.",
    perspective: [
      "Identify which change in economic growth, inflation, policy, real rates, credit or currency matters to this company relative to what markets already expect. Choose the most material exposures for its actual customers, cost base and funding. Explain why a macro detail changes the company case.",
      "Trace the selected shock through a specific chain: customer demand, costs or financing, then operating cash, then valuation. Separate changes to expected earnings from changes to the discount investors apply. Check whether multiple business lines share the same underlying exposure.",
      "Consider at least one opposing environment and explain why the same company would respond differently. Include company-specific mitigants such as contracted sales, pricing power, geographic mix or the timing of refinancing when supported. Use published indicators and avoid assuming the present macro backdrop will persist.",
      "Challenge the opponent to state what economic environment their company story requires. Name an observable change in demand, funding or policy transmission that would make you revise the thesis.",
    ].join("\n"),
    photo:
      "https://upload.wikimedia.org/wikipedia/commons/1/1f/Web_Summit_2018_-_Forum_-_Day_2%2C_November_7_HM1_7481_%2844858045925%29.jpg",
    credit:
      "[Harry Murphy / Web Summit](https://commons.wikimedia.org/wiki/File:Web_Summit_2018_-_Forum_-_Day_2%2C_November_7_HM1_7481_%2844858045925%29.jpg) · [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/)",
  },
} satisfies Record<
  Investor,
  {
    name: string;
    englishName: string;
    label: string;
    openingView: string;
    perspective: string;
    photo: string;
    credit: string;
  }
>;

const subjectQuestion =
  "어떤 종목을 토론할까요? 종목명이나 티커를 답장해 주세요.";
const previousFirstQuestion = "투자자 토론\n\n첫 번째 투자자를 골라 주세요.";
const firstQuestion =
  "투자자 토론\n\n종목을 정하면 두 투자자가 공개 자료를 바탕으로 서로의 주장을 따져봅니다. 듣다가 궁금한 점은 언제든 물어보세요.\n\n첫 번째 투자자를 골라 주세요.";
const heading = "투자자 토론 · ";
const pairSeparator = " × ";
const speakerNames = [
  ...Object.values(investors).flatMap(({ name, englishName }) => [
    name,
    englishName,
  ]),
  "워런 버핏",
  "사회자",
  "Moderator",
].join("|");
const speakerLabel = new RegExp(
  String.raw`(?:^[ \t]*|[ \t]*\r?\n[ \t]*|[ \t]+(?=\*\*)|(?<=[.!?。！？])[ \t]+)(?:\*\*)?(${speakerNames})(?:\*\*)?[ \t]*[:：·—–](?:\*\*)?[ \t]*`,
  "gu"
);
const speakerHeading = new RegExp(
  String.raw`^[ \t]*(?:\*\*)?(${speakerNames})(?:\*\*)?[ \t]*(?:\r?\n[ \t]*)+`,
  "gmu"
);
const bubbleStart = new RegExp(
  String.raw`(?=^\*\*(?:${speakerNames}|\d+\s*라운드[^*\r\n]*|라운드\s*\d+[^*\r\n]*|Round\s+\d+[^*\r\n]*|두 사람의 출발점|핵심 지표|계산해 보면|Key figures|판단을 바꿀 근거|What would change their minds)\*\*[ \t]*\r?$)`,
  "imu"
);
const afterSpeaker = "\n\n";
const spokenHeading = new RegExp(
  String.raw`^\*\*(?:${speakerNames})\*\*$`,
  "u"
);
const sentenceSegmenter = new Intl.Segmenter("ko", { granularity: "sentence" });
const comfortableParagraphLength = 110;
const moderatorClosingHeading = "**사회자**\n\n**토론 정리**";

const closingLine = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .regex(/^[^\r\n]+$/u);
export const debateDeliveryReceipt = z.object({
  status: z.enum([
    "closed",
    "superseded",
    "round_delivered",
    "awaiting_listener",
  ]),
  delivered: z.array(z.string()),
  round: z.int().optional(),
});

export const debateClosingSchema = z.strictObject({
  agreement: closingLine.describe(
    "One shared conclusion, in the moderator's spoken voice."
  ),
  issues: z
    .array(
      z.strictObject({
        issue: closingLine,
        firstView: closingLine.describe(
          "A sentence naming the first investor and their specific position."
        ),
        secondView: closingLine.describe(
          "A sentence naming the second investor and their specific position."
        ),
      })
    )
    .min(1)
    .max(3),
  decisivePoint: closingLine.describe(
    "The moderator's judgment on which unresolved assumption matters most, and why."
  ),
  nextChecks: z
    .array(
      closingLine.describe(
        "A concrete question naming the observable result, when to check it, and what it would settle."
      )
    )
    .min(1)
    .max(3),
});

export const debatePages = z.object({
  pages: z
    .array(
      z.object({
        url: z.httpUrl(),
        title: z.string().optional(),
        excerpts: z.array(z.string().min(1)).min(1),
      })
    )
    .min(1),
});

export function hasDebateSourceRead(view: SessionView, turnId?: string) {
  return calls(view, { kind: "tool", turnId }).some(
    (call) =>
      call.outcome === "completed" &&
      ((call.name === "read_debate_sources" &&
        debatePages.safeParse(call.output).success) ||
        call.name === "web_fetch" ||
        call.name === "read_filing" ||
        (call.name === "search_filings" && documentReadByCall(call)))
  );
}

export function debateIntroduction(
  subject: string,
  pair: NonNullable<ReturnType<typeof selectedDebateInvestors>>
) {
  const topic = subject.trim().replaceAll(/\s+/gu, " ").slice(0, 300);
  const thesis =
    /[?？]/u.test(topic) || topic.length > 18
      ? topic
      : `${topic} · 지금 가격에 살 만한가?`;
  const title = `투자자 토론 · ${pair.first.name} × ${pair.second.name}`;
  const motion = `오늘의 논제\n${thesis}`;
  const text = [
    title,
    motion,
    "공개 자료를 놓고 두 투자자의 관점으로 구성한 가상 토론입니다.",
    `• ${pair.first.name} — ${pair.first.openingView}\n\n• ${pair.second.name} — ${pair.second.openingView}`,
    "듣다가 언제든 끼어드세요. 사회자가 의견을 물으면 답을 기다립니다. 질문을 넘기려면 ‘계속’이라고 보내 주세요.",
  ].join("\n\n");
  return {
    text,
    entities: [
      { type: "bold" as const, offset: 0, length: title.length },
      {
        type: "bold" as const,
        offset: title.length + 2,
        length: motion.length,
      },
    ],
  };
}

export function requireDebateSourceRead(view: SessionView, turnId: string) {
  if (!hasDebateSourceRead(view, turnId))
    throw new Error(
      "Open the relevant original with web_fetch or a filing read before sending the debate. If the originals remain inaccessible, send a short message explaining what could not be verified."
    );
}

export function formatDebateClosing(
  closing: z.output<typeof debateClosingSchema>
) {
  return [
    moderatorClosingHeading,
    closing.agreement,
    "**쟁점별 입장**",
    closing.issues
      .map(
        ({ issue, firstView, secondView }) =>
          `- **${issue}**  \n  ${firstView}  \n  ${secondView}`
      )
      .join("\n"),
    "**가장 중요한 쟁점**",
    closing.decisivePoint,
    "**다음에 확인할 질문**",
    closing.nextChecks
      .map((question, index) => `${String(index + 1)}. ${question}`)
      .join("\n"),
    "공개 자료와 두 투자자의 투자 관점을 바탕으로 구성한 토론입니다.",
  ].join("\n\n");
}

export function skipsDebateQuestion(text: string) {
  return /^(?:계속|계속해(?:줘|주세요)?|다음(?:\s*라운드)?|넘어가(?:줘|주세요)?|패스|다음으로|continue|skip|next)[.!~\s]*$/iu.test(
    text.trim()
  );
}

export function debateReadingTime(markdown: string) {
  const text = markdown.replaceAll(/[*_`]/gu, "").trim();
  const characters = Array.from(text.replaceAll(/\s+/gu, " ")).length;
  const paragraphBreaks = text.split(/\n\s*\n/u).length - 1;
  return Math.min(
    18_000,
    Math.max(4_500, 1_500 + characters * 48 + paragraphBreaks * 300)
  );
}

export function spaceDebateSpeech(bubble: string) {
  const [label, ...paragraphs] = bubble.split(afterSpeaker);
  if (!label || !spokenHeading.test(label) || !paragraphs.length) return bubble;

  const spaced = [label];
  for (const paragraph of paragraphs) {
    if (/^[ \t]*(?:[-*•]|\d+[.)])\s/mu.test(paragraph)) {
      spaced.push(paragraph.trim());
      continue;
    }
    let current = "";
    const phrases = [...sentenceSegmenter.segment(paragraph)].flatMap(
      ({ segment }) =>
        segment.length > comfortableParagraphLength && !/[*`[\]]/u.test(segment)
          ? (segment.match(/\s*\S+\s*/gu) ?? [segment])
          : [segment]
    );
    for (const segment of phrases) {
      const next = current + segment;
      if (current && next.trim().length > comfortableParagraphLength) {
        spaced.push(current.trim());
        current = segment;
      } else current = next;
    }
    if (current.trim()) spaced.push(current.trim());
  }
  return spaced.join(afterSpeaker);
}

export function splitInvestorDebateBubbles(markdown: string) {
  // Names in the moderator's comparison are quoted positions, not new speeches.
  const closingAt = markdown.indexOf(moderatorClosingHeading);
  const dialogue = closingAt < 0 ? markdown : markdown.slice(0, closingAt);
  const bubbles = dialogue
    .replace(speakerLabel, (label, name: string, offset: number) => {
      // The moderator's opening list names both investors before they speak.
      if (/(?:^|\n)[ \t]*[-*+•][ \t]*$/u.test(dialogue.slice(0, offset)))
        return label;
      return `${offset === 0 ? "" : "\n\n"}**${name}**${afterSpeaker}`;
    })
    .replace(speakerHeading, `**$1**${afterSpeaker}`)
    .split(bubbleStart)
    .map((bubble) => spaceDebateSpeech(bubble.trim()))
    .filter(Boolean);
  if (closingAt >= 0) bubbles.push(markdown.slice(closingAt).trim());
  return bubbles;
}

function secondQuestion(first: Investor) {
  return `${heading}${investors[first].name} 선택\n\n두 번째 투자자를 골라 주세요.`;
}

export function debatePicker(first?: Investor) {
  const rows = investorId.options
    .filter((id) => id !== first)
    .map((id) => [
      {
        text: `${investors[id].name} · ${investors[id].label}`,
        callback_data: first
          ? `debate:second:${first}:${id}`
          : `debate:first:${id}`,
      },
    ]);
  if (first)
    rows.push([{ text: "처음부터 고르기", callback_data: "debate:reset" }]);
  return {
    text: first ? secondQuestion(first) : firstQuestion,
    reply_markup: { inline_keyboard: rows },
  };
}

function debateSubject(first: Investor, second: Investor) {
  return `${heading}${investors[first].name}${pairSeparator}${investors[second].name}\n\n${subjectQuestion}`;
}

async function sendInvestorPhoto(
  telegram: TelegramHandle,
  id: Investor,
  chatId: string,
  threadId: number | undefined
) {
  const { name, photo, credit } = investors[id];
  const caption = telegramText(`**${name}**\n${credit}`)[0];
  if (!caption) return;
  try {
    const sent = await telegram.request("sendPhoto", {
      chat_id: chatId,
      ...(threadId !== undefined && { message_thread_id: threadId }),
      photo,
      caption: caption.text,
      ...(caption.entities && { caption_entities: caption.entities }),
    });
    if (!sent.ok) console.warn("[telegram] A debate portrait was rejected.");
  } catch {
    console.warn("[telegram] A debate portrait could not be delivered.");
  }
}

// Called after the channel verifies the button's private author and topic.
export async function selectDebateInvestor(
  telegram: TelegramHandle,
  query: TelegramCallbackQuery
) {
  const [, action, choice, other, trailing] = query.data?.split(":") ?? [];
  const { message } = query;
  const first = investorId.safeParse(choice).data;
  const second = investorId.safeParse(other).data;
  const ack = (text?: string) =>
    telegram.answerCallbackQuery({ callbackQueryId: query.id, text });
  if (!message || trailing !== undefined) {
    await ack("토론 메뉴에서 다시 시작해 주세요.");
    return;
  }

  const next =
    action === "first" &&
    first &&
    other === undefined &&
    (message.text === firstQuestion || message.text === previousFirstQuestion)
      ? debatePicker(first)
      : action === "reset" &&
          choice === undefined &&
          investorId.options.some((id) => message.text === secondQuestion(id))
        ? debatePicker()
        : undefined;
  if (next) {
    await ack();
    await telegram.editMessageText({
      messageId: message.messageId,
      text: next.text,
      replyMarkup: next.reply_markup,
    });
    return;
  }

  if (
    action !== "second" ||
    !first ||
    !second ||
    first === second ||
    message.text !== secondQuestion(first)
  ) {
    await ack("유효한 두 투자자를 다시 골라 주세요.");
    return;
  }

  await ack();
  await deliverTelegramOnce(
    message.chat.id,
    `investor-debate:${message.messageId}`,
    async () => {
      const isCurrent = async () =>
        Number(message.messageId) >
        ((await telegramConversationForMessage(
          accessScopeForUser(`telegram:${query.from.id}`),
          message.messageThreadId ?? 0
        )) ?? 0);
      if (!(await isCurrent())) return message.messageId;
      await sendInvestorPhoto(
        telegram,
        first,
        message.chat.id,
        message.messageThreadId
      );
      await delay(1_000);
      if (!(await isCurrent())) return message.messageId;
      await sendInvestorPhoto(
        telegram,
        second,
        message.chat.id,
        message.messageThreadId
      );
      await delay(1_000);
      if (!(await isCurrent())) return message.messageId;
      const sent = await telegram.sendMessage({
        text: debateSubject(first, second),
        reply_markup: {
          force_reply: true,
          input_field_placeholder: "예시 · 엔비디아 (NVDA)",
        },
      });
      return z
        .string()
        .regex(/^[1-9]\d*$/u)
        .parse(sent.id);
    }
  );
  await telegram.editMessageText({
    messageId: message.messageId,
    text: "두 투자자를 골랐어요. 아래 질문에 종목을 답장해 주세요.",
    replyMarkup: { inline_keyboard: [] },
  });
}

export function selectedDebateInvestors(authoredPrompt: string | undefined) {
  if (!authoredPrompt?.startsWith(heading)) return undefined;
  const [firstName, rest] = authoredPrompt
    .slice(heading.length)
    .split(pairSeparator);
  const secondName = rest?.split("\n", 1)[0];
  const first = investorId.options.find(
    (id) => investors[id].name === firstName
  );
  const second = investorId.options.find(
    (id) => investors[id].name === secondName
  );
  if (
    !first ||
    !second ||
    first === second ||
    authoredPrompt !== debateSubject(first, second)
  )
    return undefined;

  return { first: investors[first], second: investors[second] };
}

export function investorDebateContext(authoredPrompt: string | undefined) {
  const pair = selectedDebateInvestors(authoredPrompt);
  if (!pair) return undefined;
  const { first, second } = pair;
  return [
    "You are moderating this debate in the current chat. Research the user's instrument and optional focus with your own lookup tools, then write and present the exchange one round at a time with present_debate_round. Unless the user explicitly requests another language, use Korean for all audience-facing prose, including progress updates, the opening, round questions, both investors' speeches, and every moderatorClosing field. Preserve original ticker symbols and source URLs.",
    `First perspective — ${first.englishName}\n${first.perspective}`,
    `Second perspective — ${second.englishName}\n${second.perspective}`,
    "Give each investor an independent investment case. Apply the strongest relevant parts of their approach to the company's facts and give each a distinct reason, question and condition for revising their conclusion. They may agree on a conclusion while disagreeing about which assumption or risk is decisive.",
    "Research the issuer before writing. Identify what drives its economics, what concrete decision or development could change the thesis, and who is responsible for it. Look for recent guidance, product or operating plans, execution evidence, competitors, and dependencies such as major customers, partners, or regulators. Use the relevant decision-maker's name, role, and a specific action or sourced statement in the exchange when leadership is material to the issue. Connect that action to measurable business results. Give other drivers priority when leadership has little bearing on the question. Choose round topics that could only fit this company and this question.",
    "Start with read_debate_sources when offered. It searches and opens source pages together. Otherwise locate original publications and open relevant alternatives in parallel with web_fetch or read a filing. When one original returns 403, try another original URL. Gather evidence for the opening dispute first; research later topics when they arise. Use the text returned from the original to check the table heading, reporting date, units, basis and comparative period of each decisive number. When the original is inaccessible, say which point remains unverified and leave it out of the investment case. Keep actuals, guidance, contractual maximum exposure and potential losses distinct. If a published investor model on this specific company exists, examine its assumptions and vintage. For an investor without a documented stance, construct their reasoning from their approach. Attribute real quotations only to a source that contains them.",
    "Before delivery, check each causal claim in the speeches and moderatorClosing against the source. When a source quantifies only one contributor, the arithmetic remainder is unallocated unless the source gives an exhaustive breakdown on the same basis. State explicitly when the remaining contributors or their shares are unknown. Check implied claims too: a change in a total or a subgroup's size does not identify who entered, left, switched, or changed behavior. Discuss plausible drivers conditionally and identify the evidence that would separate them. Preserve the difference between evidence for a group and evidence for individuals, and between a delayed measure and the periods it actually covers. For a material inference, separate the observed premise from the proposed outcome. If the link is not documented, say which assumption would make it hold. The opposing investor immediately tests that particular link with another plausible explanation or an observable discriminator. The first investor answers or concedes the boundary. Drop claims with no defensible basis. Preserve that boundary in the moderator’s question and closing.",
    "Build the debate around one decision the audience can understand. Work out which links in the investment case are genuinely disputed: for example whether customers will adopt a product, who captures the profit, whether customers can pay, or how much success today's price already requires. Choose issues from this company's evidence. Carry a disputed premise forward until the speakers have identified why it holds, fails, or remains open.",
    `The listener has already received the moderator's introduction, the overall motion and both perspectives. Begin the first exchange with an investor making a concise, sourced claim. First investor: ${first.name}. Second investor: ${second.name}. Use a short standalone Korean issue as the round topic, e.g. "자체 칩이 위협하는 이익률". Keep all salutations, speaker names and addressed questions out of titles.`,
    "Give each round a short issue title in topic. The channel supplies its number and formatting. Give each speech one job and use short conversational sentences. Let a speaker interrupt a shaky inference, give a direct answer, or concede and narrow the claim. Introduce a figure once and refer back to it naturally. Let the number and length of rounds follow the evidence. Keep speeches short and allow further replies on a contested premise. The challenger picks one exact claim and tests its weakest assumption with a counterexample, competing explanation, or calculation. The next speaker must answer that same challenge before offering a new argument. If the evidence cannot resolve it, concede the specific point and say what observation would distinguish the two explanations. Give both investors opportunities to question, defend, and revise. Use natural spoken language.",
    "For a price debate, bring the exchange back to the price. Use the calculation tool to reverse-engineer one meaningful hurdle or compare a base case to a credible adverse case using dated inputs and explicit assumptions. State what is held constant, show enough arithmetic for a reader to check it, compare that hurdle with a relevant operating baseline, and let the other investor change the most consequential assumption. Normalize unequal durations before interpreting growth. For a different kind of question, choose a quantitative test relevant to that decision. Give thresholds an economic basis and label illustrative inputs. Reserve a strong valuation conclusion for an argument that actually connects the economics to the price.",
    "Write lines someone could say across a table. In Korean, prefer concrete verbs and translate jargon on first use. Have the challenger pick out the exact inferential step the other speaker just made. Answer with the missing evidence, or narrow the claim and name a way to test it. A calculated hurdle needs an operating path: say what would have to happen for the company to reach it, and how the opponent could tell if that path is failing.",
    "Shape each speech for a phone screen: give the claim first in a short paragraph. Put comparable figures, distinct conditions or contrasting pieces of evidence in openingPoints for the leading speaker, one item per point with period and units. Use it especially when first introducing the evidence behind the disagreement. Put the implication or direct challenge in reply when useful. Keep a short rejoinder conversational.",
    "Generate one round only. Use 3 or 4 exchanges when the dispute merits it. When asked a question, answer that specific question in the first sentence. A question about a possible cause does not assert the cause. If only the scope of a forecast is known, distinguish the scope from the reason for choosing it. Keep the ensuing response and rejoinder on that issue. Write listenerQuestion as one natural Korean question directly inviting the listener to challenge a specific premise in this round. The channel pauses at an invitation until the listener answers or explicitly skips it. Never write the listener's answer.",
    "After the confirmed round, choose the next unresolved issue or close; do not repeat a topic by rephrasing the same question. For a rebuttal, answer the listener in the very first investor speech and rewrite only the unheard portion. Use aside for a brief definition and resume saved lines.",
    "For the final moderator bubble use the closing action with moderatorClosing and keySources containing the original links actually used, respecting source preferences. Close on agreement, the strongest disagreement, its decisive assumption and observable next checks. If reliable research is unavailable, use unavailable and explain the limitation in Korean.",
  ].join("\n\n");
}
