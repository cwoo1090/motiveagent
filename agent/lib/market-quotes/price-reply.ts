import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { marketDate, marketTimeZones } from "@shared/market-data/toss";
import { lastBarClosed } from "@shared/telegram-chart/studies";
import { publicPageUrl } from "@shared/personal-memory/retention";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { webChatMarketPrincipal } from "./webchat-principal";
import type { availableMarketCandles, marketCandlesInput } from "./candles";
import type { readMarketQuote } from "./toss";

const priceReplyLanguage = z
  .enum(["ko", "en"])
  .optional()
  .describe(
    "In WebChat or Telegram, set the user's language when a verified price alone fully answers the request. Call alone; a successful final price ends the turn. Omit for charts, interpretation or additional work."
  );
const citePriceSource = z
  .boolean()
  .optional()
  .describe(
    "Include the provider link when requested in this message or by an applicable saved preference. The current request takes precedence."
  );
export const priceReplyOptions = z.object({
  reply_language: priceReplyLanguage,
  cite_source: citePriceSource,
  reply_format: z
    .enum(["number", "date_price"])
    .optional()
    .describe(
      "Use number for only the price digits; date_price for only exchange date and price. A valid standalone quote or exact single-date close is delivered in this format."
    ),
});
type Options = z.infer<typeof priceReplyOptions>;
interface Price {
  unit: "USD" | "KRW" | "POINTS";
  name: string;
  symbol: string;
  source: { url: string };
}
const positivePrice = z
  .string()
  .max(48)
  .regex(/^\d+(?:\.\d+)?$/u)
  .refine((value) => Number.isFinite(Number(value)) && Number(value) > 0);
const signedPercent = z
  .string()
  .max(48)
  .regex(/^-?\d+(?:\.\d+)?$/u)
  .refine((value) => Number.isFinite(Number(value)));

function reply(
  context: ToolContext,
  options: Options,
  data: Price,
  price: string,
  basis: string,
  date: string
) {
  const telegram = context.channel.kind === "channel:telegram";
  const principal = telegram
    ? invitedTelegramPrincipal(context)
    : context.channel.kind === "channel:eve" && webChatMarketPrincipal(context);
  if (!principal || !positivePrice.safeParse(price).success) return {};
  const language = options.reply_language ?? "en";
  const source = publicPageUrl(data.source.url);
  if (!source) return {};
  const [whole, fraction] = price.split(".");
  const grouped =
    (whole ?? price).replace(/\B(?=(\d{3})+(?!\d))/gu, ",") +
    (fraction ? "." + fraction : "");
  const unit =
    data.unit === "POINTS"
      ? " pt"
      : language === "ko" && data.unit === "KRW"
        ? "원"
        : " " + data.unit;
  const name = telegram
    ? data.name
    : data.name.replace(/[\\`*_[\]<>~]/gu, "\\$&");
  const label = name === data.symbol ? name : name + " (" + data.symbol + ")";
  const target = source.replaceAll("(", "%28").replaceAll(")", "%29");
  const citation = options.cite_source
    ? telegram
      ? ` · ${source}`
      : ` · [${language === "ko" ? "토스증권" : "Toss Securities"}](${target})`
    : "";
  if (options.reply_format) {
    const compact =
      options.reply_format === "number" ? price : date + " · " + grouped + unit;
    return {
      webChatPriceReply: compact + citation,
      webChatPriceLabel:
        options.reply_format === "number" ? label + " · " + basis : label,
    };
  }
  return {
    webChatPriceReply: telegram
      ? `${label} · ${basis}\n\n${grouped}${unit}${citation}`
      : `${label} · ${basis}\n\n**${grouped}${unit}**${citation}`,
  };
}

export function currentPriceReply(
  context: ToolContext,
  options: Options,
  data: Extract<
    Awaited<ReturnType<typeof readMarketQuote>>,
    { status: "available" }
  >,
  includeChange: boolean
) {
  if (
    (!options.reply_language && !options.reply_format) ||
    (includeChange && options.reply_format)
  )
    return {};
  const language = options.reply_language ?? "en";
  if (!data.asOf || Date.parse(data.asOf) > Date.parse(data.observedAt))
    return {};
  const market = data.unit === "USD" ? "US" : "KR";
  const zone = marketTimeZones[market];
  const time = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "shortOffset",
  }).format(new Date(data.asOf));
  let basis = (language === "ko" ? "최근 시세 · " : "Latest quote · ") + time;
  if (includeChange) {
    const change = signedPercent.safeParse(data.changePercent).data;
    if (!change) return {};
    basis +=
      (language === "ko" ? " · 전일 종가 대비 " : " · vs. previous close ") +
      (Number(change) > 0 ? "+" : "") +
      change +
      "%";
  }
  return reply(
    context,
    options,
    data,
    data.price,
    basis,
    marketDate(market, new Date(data.asOf))
  );
}

export function dailyCloseReply(
  context: ToolContext,
  input: z.infer<typeof marketCandlesInput> & Options,
  data: z.output<typeof availableMarketCandles>
) {
  if (!input.reply_language && !input.reply_format) return {};
  const language = input.reply_language ?? "en";
  const { period } = input;
  if (
    input.interval !== "1d" ||
    period.kind !== "dates" ||
    period.from !== period.through ||
    !data.complete ||
    data.candles.length !== 1 ||
    data.count !== 1 ||
    !data.observedAt
  )
    return {};
  const [candle] = data.candles;
  if (
    !candle ||
    marketDate(data.unit === "USD" ? "US" : "KR", new Date(candle.at)) !==
      period.from ||
    lastBarClosed(candle.at, {
      interval: "1d",
      timeZone: data.timeZone,
      observedAt: Date.parse(data.observedAt),
    }) !== true
  )
    return {};
  const close =
    data.unit === "POINTS"
      ? language === "ko"
        ? " 종가"
        : " close"
      : language === "ko"
        ? " 조정 종가"
        : " adjusted close";
  return reply(
    context,
    input,
    data,
    candle.close,
    period.from + close,
    period.from
  );
}
