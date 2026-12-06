import { simulateReadableStream, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { openRouterCostMiddleware } from "@agent/lib/openrouter-cost";

const finish = {
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 8, noCache: 5, cacheRead: 3, cacheWrite: 0 },
    outputTokens: { total: 4, text: 3, reasoning: 1 },
  },
} as const;

describe("OpenRouter billing metadata", () => {
  it.each([
    { usage: { cost: 0 }, expected: 0 },
    { usage: { cost: 0.0042 }, expected: 0.0042 },
    { usage: { totalTokens: 12 }, expected: undefined },
  ])("forwards only a reported cost ($usage)", async ({ usage, expected }) => {
    const metadata = { openrouter: { usage, provider: "Google" } };
    const provider = new MockLanguageModelV4({
      doGenerate: {
        ...finish,
        warnings: [],
        content: [],
        providerMetadata: metadata,
      },
    });
    const model = wrapLanguageModel({
      model: provider,
      middleware: openRouterCostMiddleware,
    });

    const result = await model.doGenerate({ prompt: [] });
    expect(result.usage).toEqual(finish.usage);
    expect(result.providerMetadata?.openrouter).toEqual(metadata.openrouter);
    expect(result.providerMetadata?.gateway?.cost).toBe(expected);
    expect(provider.doGenerateCalls).toHaveLength(1);
  });

  it("preserves an existing gateway cost", async () => {
    const metadata = {
      gateway: { cost: 0.02 },
      openrouter: { usage: { cost: 0.01 } },
    };
    const provider = new MockLanguageModelV4({
      doGenerate: {
        ...finish,
        warnings: [],
        content: [],
        providerMetadata: metadata,
      },
    });
    const model = wrapLanguageModel({
      model: provider,
      middleware: openRouterCostMiddleware,
    });
    expect((await model.doGenerate({ prompt: [] })).providerMetadata).toEqual(
      metadata
    );
  });

  it("adds the charge only to the streamed finish", async () => {
    const metadata = {
      openrouter: { usage: { cost: 0.007 }, provider: "Google" },
    };
    const delta = { type: "text-delta", id: "1", delta: "ok" } as const;
    const end = {
      type: "finish",
      ...finish,
      providerMetadata: metadata,
    } as const;
    const provider = new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [delta, end],
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      },
    });
    const model = wrapLanguageModel({
      model: provider,
      middleware: openRouterCostMiddleware,
    });

    const result = await model.doStream({ prompt: [] });
    const reader = result.stream.getReader();
    expect((await reader.read()).value).toEqual(delta);
    expect((await reader.read()).value).toEqual({
      ...end,
      providerMetadata: { ...metadata, gateway: { cost: 0.007 } },
    });
    expect((await reader.read()).done).toBe(true);
    expect(provider.doStreamCalls).toHaveLength(1);
  });
});
