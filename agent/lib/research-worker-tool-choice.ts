import type { LanguageModelMiddleware } from "ai";
import type { DynamicModelContext } from "eve";
import { calls } from "eve/events";
import { z } from "zod";
import { workerFetchScope } from "@agent/lib/worker-fetch-scope";
import { isSourceComparison } from "@agent/lib/mode";
import {
  documentReadBySearch,
  filingDocumentSchema,
} from "@agent/lib/filings/filing-evidence";

const sources = z.array(z.object({ url: z.httpUrl() })).min(1);
const searchResult = z.object({
  status: z.literal("completed"),
  results: sources,
});
const readyChart = z.object({
  status: z.literal("chart_ready"),
  id: z.uuidv4(),
});
const retrievalOutputs = new Map<string, z.ZodType>([
  ["exa_search", searchResult],
  ["openrouter_web_search", searchResult],
  ["web_search", z.object({ results: sources })],
  ["web_fetch", z.object({ content: z.string().trim().min(1) })],
  ["run_python", z.object({ status: z.literal("ok") })],
  ["summarize_table", z.object({ status: z.literal("ok") })],
  ["read_filing", filingDocumentSchema],
  [
    "get_market_quote",
    z.object({ status: z.literal("available"), price: z.string().min(1) }),
  ],
  [
    "get_market_candles",
    z.object({ status: z.literal("available"), count: z.number().positive() }),
  ],
  [
    "get_investor_flow",
    z.object({
      status: z.literal("available"),
      records: z.array(z.object({ date: z.iso.date() })).min(1),
    }),
  ],
  [
    "get_sector_performance",
    z.object({ status: z.literal("available"), changePercent: z.number() }),
  ],
  ["create_price_chart", readyChart],
  ["annotate_price_chart", readyChart],
  [
    "inspect_chart_series",
    z.object({
      status: z.literal("available"),
      rows: z.array(z.unknown()).min(1),
    }),
  ],
  [
    "run_browser",
    z.object({
      status: z.literal("success"),
      message: z.string().trim().min(1),
    }),
  ],
]);

const requireWorkerAction: LanguageModelMiddleware = {
  transformParams: async ({ params }) => {
    const { tools, toolChoice } = params;
    if (
      (toolChoice && toolChoice.type !== "auto") ||
      !tools?.some((tool) => tool.name === "finish-chat-task") ||
      !tools.some(
        (tool) =>
          retrievalOutputs.has(tool.name) || tool.name === "search_filings"
      )
    )
      return params;
    // The worker may continue researching. Only its finish tool delivers a reply.
    return { ...params, toolChoice: { type: "required" } };
  },
};

export function researchWorkerToolChoice(ctx: DynamicModelContext) {
  const caller = ctx.session.auth.current ?? ctx.session.auth.initiator;
  if (
    ctx.channel.kind !== "channel:chat-task" ||
    caller?.authenticator !== "chat-task-worker" ||
    isSourceComparison(ctx) ||
    !ctx.turn
  )
    return [];

  const scope = workerFetchScope(ctx);
  const hasResult = calls(ctx.view, { kind: "tool", turnId: ctx.turn.id }).some(
    (call) =>
      call.outcome === "completed" &&
      (call.name === "search_filings"
        ? scope && documentReadBySearch(call.input, call.output, scope) !== null
        : retrievalOutputs.get(call.name)?.safeParse(call.output).success)
  );
  return hasResult ? [requireWorkerAction] : [];
}
