import type { LanguageModelMiddleware, ProviderMetadata } from "ai";
import { z } from "zod";

const billedUsage = z.object({ cost: z.number().nonnegative() });

function withEveCost(metadata: ProviderMetadata | undefined) {
  if (!metadata || metadata.gateway?.cost != null) return metadata;
  const usage = billedUsage.safeParse(metadata.openrouter?.usage);
  if (!usage.success) return metadata;

  // Eve reads the dollar amount in gateway.cost when recording model usage.
  return {
    ...metadata,
    gateway: { ...metadata.gateway, cost: usage.data.cost },
  };
}

export const openRouterCostMiddleware: LanguageModelMiddleware = {
  wrapGenerate: async ({ doGenerate }) => {
    const result = await doGenerate();
    return {
      ...result,
      providerMetadata: withEveCost(result.providerMetadata),
    };
  },
  wrapStream: async ({ doStream }) => {
    const result = await doStream();
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            controller.enqueue(
              part.type === "finish"
                ? {
                    ...part,
                    providerMetadata: withEveCost(part.providerMetadata),
                  }
                : part
            );
          },
        })
      ),
    };
  },
};
