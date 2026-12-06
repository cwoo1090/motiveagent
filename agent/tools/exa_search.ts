import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import { openRouterHydrogen } from "@shared/chat/models";
import { env } from "@shared/environment";

const resultCount = 5;
const highlightCharacters = 1_600;
const resultSchema = z.object({
  url: z.httpUrl(),
  title: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
});
const responseSchema = z.object({
  requestId: z.string().optional(),
  results: z.array(z.unknown()).optional(),
  costDollars: z
    .object({ total: z.number().nonnegative() })
    .nullish()
    .catch(null),
});

const search = defineTool({
  description:
    "Search the public web for sources and relevant passages. Use focus to specify the figures, scope or table headings the excerpts should cover. On a follow-up lookup, target just the missing evidence.",
  inputSchema: z.strictObject({
    query: z.string().trim().min(1).max(500),
    focus: z.string().trim().min(1).max(400).optional(),
  }),
  async execute({ query, focus }, { abortSignal }) {
    const unavailable = { status: "unavailable" as const, query, results: [] };
    if (!env.EXA_API_KEY) return unavailable;
    try {
      const response = await fetch("https://api.exa.ai/search", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.EXA_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query,
          type: "auto",
          numResults: resultCount,
          contents: {
            highlights: {
              query: focus ?? query,
              maxCharacters: highlightCharacters,
            },
          },
        }),
        signal: AbortSignal.any([abortSignal, AbortSignal.timeout(20_000)]),
      });
      const parsed = responseSchema.safeParse(await response.json());
      if (!parsed.success) return unavailable;
      const { requestId, results, costDollars } = parsed.data;
      const searchUsage = {
        responseId: requestId,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: costDollars?.total ?? null,
      };
      if (!response.ok || !results) return { ...unavailable, searchUsage };

      const sources = results.slice(0, resultCount).flatMap((item) => {
        const result = resultSchema.safeParse(item);
        if (!result.success) return [];
        const { url, title, highlights } = result.data;
        return [
          {
            url,
            title: title?.slice(0, 240),
            excerpt: highlights?.length
              ? highlights.join("\n").trim()
              : undefined,
          },
        ];
      });
      // Exa can return more than the requested highlight length. Let longer
      // sources use spare room from short results within one search budget.
      let spare =
        resultCount * highlightCharacters -
        sources.reduce(
          (used, source) =>
            used + Math.min(source.excerpt?.length ?? 0, highlightCharacters),
          0
        );
      const bounded = sources.map((source) => {
        const length = source.excerpt?.length ?? 0;
        const extra = Math.min(
          spare,
          Math.max(0, length - highlightCharacters)
        );
        spare -= extra;
        const limit = highlightCharacters + extra;
        if (length <= limit) return source;
        return {
          url: source.url,
          title: source.title,
          excerpt: source.excerpt?.slice(0, limit).trimEnd(),
          excerptTruncated: true,
        };
      });
      return {
        status: "completed" as const,
        query,
        results: bounded,
        searchUsage,
      };
    } catch {
      abortSignal.throwIfAborted();
      return unavailable;
    }
  },
  toModelOutput({ status, query, results }) {
    return toolOutput.json({ status, query, results });
  },
});

const searchTools = { exa_search: search };
export default defineDynamic((context) =>
  context.model.id === openRouterHydrogen.id && env.EXA_API_KEY
    ? resolveModeValue(context, {
        interactive: searchTools,
        "chat-task-worker": searchTools,
        "scheduled-worker": searchTools,
      })
    : null
);
