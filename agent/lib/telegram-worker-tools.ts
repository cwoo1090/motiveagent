import type { LanguageModelMiddleware } from "ai";

const researchTools = [
  "get_market_quote",
  "get_market_candles",
  "exa_search",
  "openrouter_web_search",
  "web_fetch",
  "get_investor_flow",
  "get_sector_performance",
  "search_filings",
  "read_filing",
  "import_public_table",
  "run_python",
  "create_price_chart",
  "inspect_chart_series",
  "annotate_price_chart",
];
// Restrict worker calls in both directions, including streamed provider tool calls.
export const telegramTaskTools = restrictedTools(
  new Set([
    ...researchTools,
    "prepare_comparison_image",
    "summarize_table",
    "list_analysis_snapshots",
    "finish-chat-task",
    "notes__read",
    "notes__read_connection",
  ])
);
export const telegramReviewTools = restrictedTools(
  new Set([...researchTools, "ask_question", "no_reply"])
);

export const personalReviewTools = restrictedTools(
  new Set([
    "exa_search",
    "openrouter_web_search",
    "web_search",
    "web_fetch",
    "search_filings",
    "read_filing",
    "finish-personal-review",
  ]),
  true
);

function restrictedTools(
  allowedTools: ReadonlySet<string>,
  requireTool = false
): LanguageModelMiddleware {
  return {
    async transformParams({ params }) {
      const tools = params.tools?.filter(
        (tool) => tool.type === "function" && allowedTools.has(tool.name)
      );
      const choice = params.toolChoice;
      if (
        choice?.type === "tool" &&
        !tools?.some((tool) => tool.name === choice.toolName)
      )
        throw new Error("This tool is unavailable to this research worker.");
      return {
        ...params,
        tools,
        ...(requireTool &&
          (!choice || choice.type === "auto") && {
            toolChoice: { type: "required" as const },
          }),
      };
    },
    async wrapGenerate({ doGenerate, params }) {
      const result = await doGenerate();
      const names = params.tools?.map((tool) => tool.name) ?? [];
      for (const part of result.content) checkToolPart(part, names);
      return result;
    },
    async wrapStream({ doStream, params }) {
      const result = await doStream();
      const names = params.tools?.map((tool) => tool.name) ?? [];
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              checkToolPart(part, names);
              controller.enqueue(part);
            },
          })
        ),
      };
    },
  };
}

function checkToolPart(
  part: { type: string; toolName?: string; providerExecuted?: boolean },
  names: readonly string[]
) {
  if (
    part.type === "tool-approval-request" ||
    part.type === "tool-result" ||
    ((part.type === "tool-input-start" || part.type === "tool-call") &&
      (part.providerExecuted || !names.includes(part.toolName ?? "")))
  ) {
    throw new Error("This tool is unavailable to this research worker.");
  }
}
