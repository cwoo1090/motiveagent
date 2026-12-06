import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { openRouterHydrogen } from "@shared/chat/models";
import { env } from "@shared/environment";

export const hydrogenContextWindow = 1_048_576;

export function openRouterMotiveModel(
  reasoningEffort?: "low" | "medium" | null,
  maxOutputTokens = 8_192
) {
  if (!env.OPENROUTER_API_KEY)
    throw new Error("Gemini 4 Hydrogen requires OPENROUTER_API_KEY.");
  const openRouter = createOpenRouter({ apiKey: env.OPENROUTER_API_KEY });
  return openRouter.chat(openRouterHydrogen.modelId, {
    extraBody: { max_tokens: maxOutputTokens },
    ...(reasoningEffort && {
      provider: { sort: "latency", allow_fallbacks: true },
      reasoning: { effort: reasoningEffort },
    }),
  });
}
