import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel } from "ai";
import { defineAgent } from "eve";
import { openRouterCostMiddleware } from "@agent/lib/openrouter-cost";
import { env } from "@shared/environment";
import { browserReplyMiddleware } from "./reply";

const openRouter = createOpenRouter({ apiKey: env.OPENROUTER_API_KEY });

export default defineAgent({
  tool: false,
  description:
    "Execute one bounded browser assignment for the coordinator. Independent research uses public HTTPS pages in an isolated browser.",
  model: wrapLanguageModel({
    middleware: [openRouterCostMiddleware, browserReplyMiddleware],
    model: openRouter.chat("meta/muse-ember", {
      reasoning: { effort: "low" },
    }),
  }),
  modelContextWindowTokens: 1_048_576,
  reasoning: "low",
  compaction: {
    threshold: 0.7,
  },
});
