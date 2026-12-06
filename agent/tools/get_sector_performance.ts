import { defineDynamic, defineTool } from "eve/tools";
import {
  readSectorPerformance,
  sectorPerformanceInput,
} from "@agent/lib/market-quotes/sectors";
import { tossMarketQuoteConfigured } from "@agent/lib/market-quotes/toss";
import { marketChartPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { onDemandInChat } from "@agent/lib/chat-tools";

const getSectorPerformance = defineTool({
  description:
    "Look up the latest KR or US sector percentage change for one native trading period. Provide a stock name/ticker to discover its verified common-share sectors, or a user-selected sector name/ID. Supplying both verifies membership. For choose_sector, present verified stock candidates if supplied and ask which peer group to use; complete=false means additional groups may exist. changePercent is already a percentage. The provider gives no dated sector series or exact start/end timestamps; describe these as latest period returns, without claiming a historical or time-aligned spread. Name the provider only when asked.",
  inputSchema: sectorPerformanceInput,
  execute(input, { abortSignal }) {
    return readSectorPerformance(input, abortSignal);
  },
});

export default defineDynamic((context) =>
  tossMarketQuoteConfigured && marketChartPrincipal(context)
    ? onDemandInChat(context, getSectorPerformance)
    : null
);
