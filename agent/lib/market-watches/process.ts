import {
  readMarketQuote,
  tossMarketQuoteConfigured,
} from "@agent/lib/market-quotes/toss";
import {
  sendTelegramReport,
  TelegramDeliveryUncertain,
} from "@agent/lib/telegram-report";
import {
  claimMarketWatchAlerts,
  claimMarketWatchValidations,
  claimMarketWatches,
  finishMarketWatch,
  finishMarketWatchValidation,
  settleMarketWatchAlert,
} from "@db/services/market-watches";
import {
  readTelegramSessionDestination,
  saveTelegramMessageAnchor,
} from "@db/services/telegram-message-anchors";
import { env } from "@shared/environment";
import { marketDate } from "@shared/market-data/toss";
import { marketWatchDocumentKinds } from "@shared/market-data/watch";
import { watchFindingIdPrefix } from "@shared/chat/finding-id";
import {
  checkWatchFilings,
  checkWatchNews,
  checkWatchPrice,
  isRegularMarketTime,
  watchIntervalMinutes,
} from "./evaluate";
import { discoverNews, issuerReleases, secFilings } from "./sources";
import { checkDartWatch, readDartWatchFilings } from "./dart";
import {
  candleWatchRequirements,
  checkCandleWatch,
  loadWatchCandles,
  readWatchInputs,
} from "./technical";
import { validateMarketWatchRule } from "./validation";

const minute = 60_000;
const days = 24 * 60 * minute;

export async function validateMarketWatches(now = new Date()) {
  const due = await claimMarketWatchValidations(now);
  await Promise.allSettled(
    due.map(async (watch) => {
      const result = await validateMarketWatchRule(
        watch.rule,
        now,
        AbortSignal.timeout(45_000)
      ).catch(() => ({
        error:
          watch.language === "ko"
            ? "감시 조건을 검증하지 못했어요. 종목, 조건과 필요한 데이터를 확인해 주세요."
            : "The watch could not be verified. Check the instrument, rule, and required data.",
      }));
      await finishMarketWatchValidation(watch, result);
    })
  );
}

export async function checkMarketWatches(now = new Date()) {
  const due = await claimMarketWatches(now);
  const quotes = new Map<string, ReturnType<typeof readMarketQuote>>();
  const filings = new Map<string, ReturnType<typeof secFilings>>();
  const dartListings = new Map<
    string,
    ReturnType<typeof readDartWatchFilings>
  >();
  const feeds = new Map<string, ReturnType<typeof issuerReleases>>();
  const searches = new Map<string, ReturnType<typeof discoverNews>>();
  const candles = new Map<string, ReturnType<typeof loadWatchCandles>>();
  const candleCounts = new Map<string, number>();
  for (const { rule } of due) {
    if (rule.kind !== "technical" && rule.kind !== "python") continue;
    for (const [interval, count] of Object.entries(
      candleWatchRequirements(rule)
    )) {
      const key = `${rule.market}:${rule.symbol}:${interval}`;
      candleCounts.set(key, Math.max(count, candleCounts.get(key) ?? 0));
    }
  }

  await Promise.allSettled(
    due.map(async (watch) => {
      const { rule } = watch;
      const cadence = watchIntervalMinutes(rule);
      let nextAt = new Date(now.getTime() + cadence * minute);
      const result = await (async (): Promise<
        Omit<Parameters<typeof finishMarketWatch>[1], "nextAt">
      > => {
        if (rule.kind === "price_cross") {
          if (!env.MOTIVE_PRICE_WATCHES || !tossMarketQuoteConfigured)
            return { status: "unavailable" };
          if (!isRegularMarketTime(rule.market, now))
            return { status: "market_closed" };
          const key = `${rule.market}:${rule.symbol}`;
          const read =
            quotes.get(key) ??
            readMarketQuote(rule.symbol, false, AbortSignal.timeout(9_000));
          quotes.set(key, read);
          const quote = await read;
          return quote.status === "available"
            ? checkWatchPrice(watch, quote, now)
            : { status: "unavailable" };
        }
        if (rule.kind === "sec_filing") {
          const read = filings.get(rule.symbol) ?? secFilings(rule.symbol);
          filings.set(rule.symbol, read);
          const checked = checkWatchFilings(watch, await read, now);
          if (checked.alert && watch.mode === "each_change")
            nextAt = new Date(now.getTime() + minute);
          return checked;
        }
        if (rule.kind === "dart_filing") {
          if (!env.DART_API_KEY || !rule.corpCode)
            return { status: "unavailable" };
          const today = marketDate("KR", now);
          const start = watch.state.dart?.from ?? today;
          const key = `${rule.corpCode}:${start}:${today}`;
          const read =
            dartListings.get(key) ??
            readDartWatchFilings(rule.corpCode, start, today);
          dartListings.set(key, read);
          const checked = checkDartWatch(watch, rule, await read, now);
          if (checked.alert && watch.mode === "each_change")
            nextAt = new Date(now.getTime() + minute);
          return checked;
        }
        if (rule.kind === "technical" || rule.kind === "python") {
          if (!env.MOTIVE_PRICE_WATCHES || !tossMarketQuoteConfigured)
            return { status: "unavailable" };
          // Keep one poll for the final regular-session bar after its interval ends.
          if (
            rule.evaluation === "1m" &&
            !isRegularMarketTime(rule.market, now) &&
            !isRegularMarketTime(
              rule.market,
              new Date(now.getTime() - 5 * minute)
            )
          )
            return { status: "market_closed" };
          const inputs = await readWatchInputs(rule, (interval, count) => {
            const key = `${rule.market}:${rule.symbol}:${interval}`;
            const read =
              candles.get(key) ??
              loadWatchCandles(
                rule,
                interval,
                candleCounts.get(key) ?? count,
                now,
                AbortSignal.timeout(12_000)
              );
            candles.set(key, read);
            return read;
          });
          const checked = await checkCandleWatch(watch, rule, inputs, now);
          if (
            checked.alert &&
            rule.kind === "technical" &&
            watch.mode === "each_change"
          )
            nextAt = new Date(now.getTime() + minute);
          return checked;
        }
        const since = new Date(
          Math.floor(now.getTime() / days) * days - 3 * days
        );
        const search =
          searches.get(rule.query) ?? discoverNews(rule.query, since);
        searches.set(rule.query, search);
        const feed =
          rule.issuerSymbol && env.MOTIVE_IR_FEEDS?.[rule.issuerSymbol];
        const releases = feed
          ? (feeds.get(feed) ?? issuerReleases(feed))
          : Promise.resolve([]);
        if (feed) feeds.set(feed, releases);
        const [news, issuer] = await Promise.allSettled([search, releases]);
        const items = [
          ...(news.status === "fulfilled" ? news.value : []),
          ...(issuer.status === "fulfilled" ? issuer.value : []),
        ];
        const checked = await checkWatchNews(watch, items, now);
        return news.status === "rejected" || issuer.status === "rejected"
          ? { ...checked, status: "unavailable" }
          : checked;
      })().catch(() => ({ status: "unavailable" as const }));
      await finishMarketWatch(watch, { ...result, nextAt }, now);
    })
  );
}

export async function deliverMarketWatchAlerts(now = new Date()) {
  const due = await claimMarketWatchAlerts(now);
  await Promise.allSettled(
    due.map(async ({ alert, watch }) => {
      const attempt = alert.attempts + 1;
      const scope = { userId: watch.userId, workspaceId: watch.workspaceId };
      const destination =
        watch.channel === "telegram"
          ? await readTelegramSessionDestination(scope, watch.sessionId)
          : undefined;
      if (
        watch.channel === "telegram" &&
        (!destination || destination.topicId !== watch.topicId)
      ) {
        await settleMarketWatchAlert(
          alert.id,
          attempt,
          "pending",
          "suppressed"
        );
        return;
      }
      if (!destination) {
        await settleMarketWatchAlert(alert.id, attempt, "pending", "sent");
        return;
      }
      const id = watchFindingIdPrefix + alert.id;
      let text = alert.text;
      if (marketWatchDocumentKinds.includes(watch.rule.kind)) {
        const link = alert.evidence.url
          .replaceAll("(", "%28")
          .replaceAll(")", "%29");
        text += `\n\n[${watch.language === "ko" ? "원문" : "Original"}](${link})`;
      }
      const delivery = { submitted: false };
      try {
        const status = await sendTelegramReport({
          deliveryId: id,
          chatId: destination.chatId,
          topicId: watch.topicId,
          replyToMessageId: watch.anchorId || undefined,
          texts: [text],
          startAt: 0,
          async beforePart() {
            delivery.submitted = await settleMarketWatchAlert(
              alert.id,
              attempt,
              "pending",
              "uncertain"
            );
            if (!delivery.submitted)
              throw new Error("The alert is no longer eligible for delivery.");
          },
          async checkpoint(_nextPart, messageId) {
            await settleMarketWatchAlert(
              alert.id,
              attempt,
              "uncertain",
              "sent"
            );
            await saveTelegramMessageAnchor(scope, {
              sessionId: watch.sessionId,
              topicId: watch.topicId,
              conversationStart: destination.conversationStart,
              messageId: String(messageId),
              findingId: id,
            });
          },
        });
        if (status === "suppressed")
          await settleMarketWatchAlert(
            alert.id,
            attempt,
            "pending",
            "suppressed"
          );
      } catch (error) {
        if (error instanceof TelegramDeliveryUncertain) return;
        await settleMarketWatchAlert(
          alert.id,
          attempt,
          delivery.submitted ? "uncertain" : "pending",
          attempt >= 4 ? "suppressed" : "pending",
          new Date(Date.now() + 5 * minute)
        );
      }
    })
  );
}
