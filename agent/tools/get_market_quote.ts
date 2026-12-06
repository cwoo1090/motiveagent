import {
  currentPriceReply,
  priceReplyOptions,
} from "@agent/lib/market-quotes/price-reply";
import { marketPriceAnswer } from "@shared/chat/market-price-reply";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import {
  readMarketQuote,
  tossMarketQuoteConfigured,
} from "@agent/lib/market-quotes/toss";
import { resolveModeValue } from "@agent/lib/mode";

const getMarketQuote = defineTool({
  description:
    "For a standalone WebChat or Telegram quote, set reply_language to deliver the verified price immediately. Get a Korean or US stock quote, or the KOSPI/KOSDAQ index level, directly from Toss Securities. Use the company name or ticker. Request includeChange only when the user asks about the day's percentage move or it is material to the question. Report the price, unit and asOf time. Follow the current request and saved preference when displaying the source. observedAt is the server observation time. When the result lists candidates, ask which security the user means if their request does not identify one. Use public research to explain why a price moved.",
  endsTurn: (output) => marketPriceAnswer.safeParse(output).success,
  inputSchema: z.strictObject({
    ...priceReplyOptions.shape,
    query: z.string().trim().min(1).max(100),
    includeChange: z.boolean().optional(),
    showWhileWorking: z
      .boolean()
      .optional()
      .describe(
        "In WebChat and Telegram set true when the user asks for the current quote along with other work. The chat shows the verified quote as soon as it is available while you finish the answer. Omit for internal evidence."
      ),
  }),
  async execute(input, context) {
    const includeChange = input.includeChange ?? false;
    const result = await readMarketQuote(
      input.query,
      includeChange,
      context.abortSignal
    );
    if (input.showWhileWorking || result.status !== "available") return result;
    return {
      ...result,
      ...currentPriceReply(context, input, result, includeChange),
    };
  },
});

export default defineDynamic((context) =>
  tossMarketQuoteConfigured
    ? resolveModeValue(context, {
        interactive: getMarketQuote,
        "chat-task-worker": getMarketQuote,
        "scheduled-worker": getMarketQuote,
      })
    : null
);
