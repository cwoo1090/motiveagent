import type { SessionStreamEvent } from "eve/client";
import { describe, expect, it } from "vitest";
import {
  chatUsageSnapshot,
  combineChatUsage,
  summarizeChatUsage,
} from "./chat-usage";

describe("chat usage", () => {
  it("keeps a saved total instead of replacing it with a larger but incomplete window", () => {
    const saved = { costUsd: 0.23, inputTokens: 300000, outputTokens: 1000 };
    const window = { costUsd: 0.15, inputTokens: 400000, outputTokens: 1000 };
    expect(chatUsageSnapshot(window, saved, false)).toEqual({
      usage: saved,
      label: "Saved usage",
    });
    expect(chatUsageSnapshot(window, saved, true)).toEqual({
      usage: window,
      label: "Usage",
    });
    expect(chatUsageSnapshot(window, undefined, false)).toEqual({
      usage: window,
      label: "Loaded usage",
    });
  });

  it("sums token and complete cost usage across usage records", () => {
    expect(
      summarizeChatUsage([
        usageRecorded("run-1", 1200, 300, 0.012),
        usageRecorded("run-2", 800, 200, 0.008),
      ])
    ).toEqual({ costUsd: 0.02, inputTokens: 2000, outputTokens: 500 });
  });

  it("does not present a partial model cost as the chat total", () => {
    expect(
      summarizeChatUsage([
        usageRecorded("run-1", 1200, 300, 0.012),
        usageRecorded("run-2", 800, 200),
      ])
    ).toEqual({ costUsd: null, inputTokens: 2000, outputTokens: 500 });
  });

  it("counts search usage once, reads historical results as unpriced, and ignores other tool output", () => {
    const model = usageRecorded("run-1", 400, 60, 0.02);
    const { meta, scope } = model;
    const request: SessionStreamEvent = {
      type: "call.requested",
      meta,
      scope,
      data: {
        callId: "call-search",
        owner: { runId: "run-1" },
        capability: { kind: "tool", name: "openrouter_web_search" },
      },
    };
    const result: SessionStreamEvent = {
      type: "call.settled",
      meta,
      scope,
      data: {
        callId: "call-search",
        outcome: "completed",
        output: {
          searchUsage: {
            responseId: "gen-search",
            inputTokens: 100,
            outputTokens: 5,
            costUsd: 0.01,
          },
        },
      },
    };
    expect(summarizeChatUsage([model, request, result, result])).toEqual({
      inputTokens: 500,
      outputTokens: 65,
      costUsd: 0.03,
    });
    const direct: SessionStreamEvent = {
      ...request,
      data: {
        ...request.data,
        callId: "call-exa",
        capability: { kind: "tool", name: "exa_search" },
      },
    };
    const fee: SessionStreamEvent = {
      ...result,
      data: {
        ...result.data,
        callId: "call-exa",
        output: {
          searchUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0.007 },
        },
      },
    };
    const mixed = summarizeChatUsage([
      model,
      request,
      result,
      direct,
      fee,
      fee,
    ]);
    expect(mixed.inputTokens).toBe(500);
    expect(mixed.outputTokens).toBe(65);
    expect(mixed.costUsd).toBeCloseTo(0.037, 8);
    expect(summarizeChatUsage([model, result])).toEqual({
      inputTokens: 400,
      outputTokens: 60,
      costUsd: 0.02,
    });
    expect(
      summarizeChatUsage([
        model,
        request,
        {
          ...result,
          data: { ...result.data, output: { status: "completed" } },
        },
      ])
    ).toEqual({ inputTokens: 400, outputTokens: 60, costUsd: null });
    const delegated = usageRecorded("run-1", 100, 5, 0.01);
    expect(
      summarizeChatUsage([
        model,
        request,
        result,
        {
          ...delegated,
          data: { ...delegated.data, owner: { callId: "call-search" } },
        },
      ])
    ).toEqual({ inputTokens: 500, outputTokens: 65, costUsd: 0.03 });
  });

  it("combines persisted chat summaries for the global view", () => {
    expect(
      combineChatUsage([
        { costUsd: 0.012, inputTokens: 1200, outputTokens: 300 },
        { costUsd: 0.008, inputTokens: 800, outputTokens: 200 },
      ])
    ).toEqual({ costUsd: 0.02, inputTokens: 2000, outputTokens: 500 });
  });

  it("does not present a partial cost as the global total", () => {
    expect(
      combineChatUsage([
        { costUsd: 0.012, inputTokens: 1200, outputTokens: 300 },
        { costUsd: null, inputTokens: 800, outputTokens: 200 },
      ])
    ).toEqual({ costUsd: null, inputTokens: 2000, outputTokens: 500 });
  });
});

function usageRecorded(
  runId: string,
  inputTokens: number,
  outputTokens: number,
  costUsd?: number
): Extract<SessionStreamEvent, { type: "usage.recorded" }> {
  return {
    data: {
      kind: "model",
      owner: { runId },
      usage: {
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd,
        inputTokens,
        outputTokens,
      },
    },
    meta: {
      at: "2026-08-26T00:00:00.000Z",
      endOfLine: true,
      position: { index: 0, line: 0 },
    },
    scope: { runId, turnId: "turn-1" },
    type: "usage.recorded",
  };
}
