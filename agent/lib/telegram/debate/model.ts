import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { localModelStep } from "@agent/lib/model-step";
import type { LanguageModelMiddleware } from "ai";

const debateTools = new Set([
  "read_debate_sources",
  "present_debate_round",
  "get_market_quote",
  "get_market_candles",
  "web_fetch",
  "search_filings",
  "read_filing",
  "run_python",
]);

// The gateway can give a quota reset in its message even without a Retry-After
// header. Retrying immediately spends the SDK retries in the same quota window.
export async function withDebateQuotaRetry<T>(
  operation: () => PromiseLike<T>,
  signal?: AbortSignal
) {
  try {
    return await operation();
  } catch (error) {
    const limited = z
      .object({
        statusCode: z.literal(429),
        message: z.string(),
        responseHeaders: z.record(z.string(), z.string()).optional(),
      })
      .safeParse(error).data;
    if (!limited) throw error;
    const seconds = Number(
      limited.responseHeaders?.["retry-after"] ??
        /retry after (\d+(?:\.\d+)?)s/iu.exec(limited.message)?.[1]
    );
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 60) throw error;
    await delay(Math.ceil(seconds * 1000) + 250, undefined, { signal });
    return operation();
  }
}

// Keep provider-hosted code execution and chat actions out of the required
// function choice. The debate has its own non-blocking listener invitations.
export function liveDebateToolChoice(subject: string): LanguageModelMiddleware {
  return {
    async wrapStream({ params, doStream }) {
      if (
        params.tools?.length === 1 &&
        params.tools[0]?.type === "function" &&
        params.tools[0].name === "read_debate_sources"
      )
        return localModelStep({
          name: "read_debate_sources",
          input: {
            query: subject,
            focus:
              "latest quarterly revenue operating drivers gross margin guidance 실적 매출 영업이익 근거",
          },
        });
      return withDebateQuotaRetry(doStream, params.abortSignal);
    },
    async transformParams({ params }) {
      const tools = params.tools?.filter(
        (tool) => tool.type === "function" && debateTools.has(tool.name)
      );
      const read = tools?.find((tool) => tool.name === "read_debate_sources");
      if (read && !tools?.some((tool) => tool.name === "present_debate_round"))
        return {
          ...params,
          tools: [read],
          toolChoice: { type: "tool", toolName: "read_debate_sources" },
        };
      return { ...params, tools, toolChoice: { type: "required" } };
    },
  };
}
