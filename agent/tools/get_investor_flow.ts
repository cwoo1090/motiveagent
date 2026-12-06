import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import {
  investorFlowEvidence,
  investorFlowInput,
  readInvestorFlow,
} from "@agent/lib/market-quotes/investor-flow";
import { tossMarketQuoteConfigured } from "@agent/lib/market-quotes/toss";
import { marketChartPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { analysisDatasetReceipt } from "@agent/lib/market-quotes/analysis-data";
import { onDemandInChat } from "@agent/lib/chat-tools";

const getInvestorFlow = defineTool({
  description:
    "Read daily individual, registered foreign, institutional and other corporate buy, sell and net share volumes for a Korean stock. Provide inclusive Seoul trading dates from and through (YYYY-MM-DD), up to 366 calendar days. Defaults to the 30 calendar days ending on through or today. Positive netBuyVolume means net buying, negative means net selling. Preserve missing values and the date and updatedAt of provisional readings. The publication label describes trading volumes. For totals give actual coverage and reportedDays when incomplete. When sampleLimited is true the records shown are a sample and totals cover all retrieved records. Use a narrower period for specific daily details.",
  inputSchema: investorFlowInput,
  async execute(input, context) {
    const result = await readInvestorFlow(input, context.abortSignal);
    return result.status === "available"
      ? { ...result, ...analysisDatasetReceipt(context, result) }
      : result;
  },
  toModelOutput(output) {
    return toolOutput.json(
      output.status === "available" ? investorFlowEvidence(output) : output
    );
  },
});

export default defineDynamic((context) =>
  tossMarketQuoteConfigured && marketChartPrincipal(context)
    ? onDemandInChat(context, getInvestorFlow)
    : null
);
