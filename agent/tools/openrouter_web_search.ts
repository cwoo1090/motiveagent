import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import { openRouterHydrogen } from "@shared/chat/models";
import { env } from "@shared/environment";

const resultCount = 5;
const publicUrl = z.url().refine((url) => {
  const protocol = new URL(url).protocol;
  return protocol === "http:" || protocol === "https:";
});
const searchCallSchema = z.object({
  type: z.enum(["openrouter:web_search", "web_search_call"]),
  status: z.literal("completed"),
  action: z.object({
    type: z.literal("search"),
    query: z.string().optional(),
    sources: z.array(z.object({ url: publicUrl })).default([]),
  }),
});
const messageSchema = z.object({
  type: z.literal("message"),
  content: z.array(z.object({ annotations: z.array(z.unknown()).optional() })),
});
const citationSchema = z.object({
  type: z.literal("url_citation"),
  url: publicUrl,
  title: z.string().nullish(),
  content: z.string().nullish(),
});
const tokens = z.number().int().nonnegative();
const providerUsageSchema = z.object({
  input_tokens: tokens,
  output_tokens: tokens,
  cost: z.number().nonnegative().nullish().catch(null),
  input_tokens_details: z
    .object({ cached_tokens: tokens.optional() })
    .nullish()
    .catch(null),
  output_tokens_details: z
    .object({ reasoning_tokens: tokens.optional() })
    .nullish()
    .catch(null),
});
const responseSchema = z.object({
  id: z.string().optional().catch(undefined),
  output: z.array(z.unknown()).catch([]),
  usage: providerUsageSchema.nullish().catch(null),
});

const search = defineTool({
  description:
    "Search the public web for an exact query and return source URLs with available titles and excerpts. Use for public discovery, including identifying an unfamiliar company or product. Check important claims in the underlying pages with web_fetch. Keep queries free of private user data.",
  inputSchema: z.strictObject({
    query: z.string().trim().min(1).max(500),
  }),
  async execute({ query }, { abortSignal }) {
    const unavailable = { status: "unavailable" as const, query, results: [] };
    if (!env.OPENROUTER_API_KEY) return unavailable;
    try {
      const response = await fetch("https://openrouter.ai/api/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: openRouterHydrogen.modelId,
          instructions:
            "Search once for the exact public query in the input. Briefly identify relevant sources with citations.",
          input: query,
          tools: [
            {
              type: "openrouter:web_search",
              parameters: {
                engine: "exa",
                max_results: resultCount,
                max_characters: 900,
                max_uses: 1,
              },
            },
          ],
          tool_choice: "required",
          max_tool_calls: 1,
          max_output_tokens: 512,
          reasoning: { effort: "low" },
          include: ["web_search_call.action.sources"],
        }),
        signal: AbortSignal.any([abortSignal, AbortSignal.timeout(20_000)]),
      });
      const parsed = responseSchema.safeParse(await response.json());
      if (!parsed.success) return unavailable;
      const { id, usage } = parsed.data;
      const searchUsage = {
        responseId: id,
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        costUsd: usage?.cost ?? null,
        cacheReadTokens: usage?.input_tokens_details?.cached_tokens,
        reasoningTokens: usage?.output_tokens_details?.reasoning_tokens,
      };
      if (!response.ok) return { ...unavailable, searchUsage };
      const call = parsed.data.output
        .map((item) => searchCallSchema.safeParse(item))
        .find((item) => item.success);
      if (!call?.success) return { ...unavailable, searchUsage };

      const citations = new Map<string, z.infer<typeof citationSchema>>();
      for (const item of parsed.data.output) {
        const message = messageSchema.safeParse(item);
        if (!message.success) continue;
        for (const part of message.data.content) {
          for (const annotation of part.annotations ?? []) {
            const citation = citationSchema.safeParse(annotation);
            if (citation.success)
              citations.set(citation.data.url, citation.data);
          }
        }
      }
      const urls = new Set(call.data.action.sources.map(({ url }) => url));
      return {
        status: "completed" as const,
        searchUsage,
        query: call.data.action.query ?? query,
        results: [...urls].slice(0, resultCount).map((url) => {
          const citation = citations.get(url);
          return {
            url,
            title: citation?.title?.slice(0, 240),
            excerpt: citation?.content?.slice(0, 900),
          };
        }),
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

const searchTools = { openrouter_web_search: search };

export default defineDynamic((context) =>
  context.model.id === openRouterHydrogen.id &&
  env.OPENROUTER_API_KEY &&
  !env.EXA_API_KEY
    ? resolveModeValue(context, {
        interactive: searchTools,
        "chat-task-worker": searchTools,
        "scheduled-worker": searchTools,
      })
    : null
);
