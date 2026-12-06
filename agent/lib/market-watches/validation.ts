import { tossMarketQuoteConfigured } from "@agent/lib/market-quotes/toss";
import { env } from "@shared/environment";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import type {
  MarketWatchRule,
  MarketWatchState,
} from "@shared/market-data/watch";
import { captureDartWatchBaseline, prepareDartWatch } from "./dart";
import { secCik } from "./sources";
import { validateCandleWatch } from "./technical";

export function prepareMarketWatchRule(rule: MarketWatchRule): MarketWatchRule {
  switch (rule.kind) {
    case "price_cross":
    case "technical":
    case "python": {
      if (!env.MOTIVE_PRICE_WATCHES || !tossMarketQuoteConfigured)
        throw new Error("Price monitoring is unavailable for this deployment.");
      const found = resolveMarketInstrument(rule.symbol);
      if (
        found.status !== "resolved" ||
        found.market !== rule.market ||
        found.unit === "POINTS"
      )
        throw new Error(
          "An unambiguous supported stock symbol and market are required."
        );
      return { ...rule, symbol: found.symbol };
    }
    case "sec_filing":
      if (!env.SEC_EDGAR_USER_AGENT)
        throw new Error(
          "SEC filing monitoring is unavailable for this deployment."
        );
      return { ...rule, forms: [...new Set(rule.forms)] };
    case "dart_filing": {
      if (!env.DART_API_KEY)
        throw new Error(
          "DART filing monitoring is unavailable for this deployment."
        );
      const { corpCode: _unverified, ...requestedRule } = rule;
      return requestedRule;
    }
    case "news_change":
      if (!env.EXA_API_KEY)
        throw new Error("News monitoring is unavailable for this deployment.");
      return rule;
    default:
      throw new Error("Unsupported market watch rule.");
  }
}

export async function validateMarketWatchRule(
  rule: MarketWatchRule,
  now: Date,
  signal: AbortSignal
): Promise<{ rule: MarketWatchRule; state?: MarketWatchState }> {
  switch (rule.kind) {
    case "technical":
    case "python":
      return { rule, state: await validateCandleWatch(rule, now, signal) };
    case "sec_filing":
      if (!(await secCik(rule.symbol)))
        throw new Error("This symbol could not be matched to an SEC filer.");
      return { rule };
    case "dart_filing":
      if (rule.corpCode)
        return {
          rule,
          state: await captureDartWatchBaseline(rule.corpCode, now),
        };
      return prepareDartWatch(rule, now);
    default:
      return { rule };
  }
}
