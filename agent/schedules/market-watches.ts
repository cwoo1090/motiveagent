import { defineSchedule } from "eve/schedules";
import {
  checkMarketWatches,
  deliverMarketWatchAlerts,
  validateMarketWatches,
} from "@agent/lib/market-watches/process";
import { env } from "@shared/environment";

export default defineSchedule({
  cron: "* * * * *",
  run({ waitUntil }) {
    if (
      !(
        env.DART_API_KEY ??
        env.SEC_EDGAR_USER_AGENT ??
        env.EXA_API_KEY ??
        env.MOTIVE_PRICE_WATCHES
      )
    )
      return;
    waitUntil(checkMarketWatches());
    waitUntil(validateMarketWatches());
    waitUntil(deliverMarketWatchAlerts());
  },
});
