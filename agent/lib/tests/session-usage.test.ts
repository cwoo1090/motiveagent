import type { Fact } from "eve/events";
import { describe, expect, it } from "vitest";
import { measuredSessionUsage } from "@agent/lib/session-usage";
import { viewOf } from "@tests/helpers/session-view";

const scope = { turnId: "turn-0", runId: "run-0" };
const nativeUsage = {
  inputTokens: 100,
  outputTokens: 10,
  cacheReadTokens: 40,
  cacheWriteTokens: 0,
  costUsd: 0.02,
};
const searchUsage = { inputTokens: 15, outputTokens: 2, costUsd: 0.005 };
const events: Fact[] = [
  {
    type: "model.requested",
    data: { runId: scope.runId, owner: { turnId: scope.turnId } },
  },
  {
    type: "usage.recorded",
    data: { kind: "model", owner: { runId: scope.runId }, usage: nativeUsage },
  },
  {
    type: "call.requested",
    scope,
    data: {
      callId: "lookup",
      owner: { runId: scope.runId },
      capability: { kind: "tool", name: "openrouter_web_search" },
      input: { query: "public revenue" },
    },
  },
  {
    type: "call.settled",
    scope,
    data: { callId: "lookup", outcome: "completed", output: { searchUsage } },
  },
];
describe("terminal session usage", () => {
  it("includes the separate search fee once in the saved snapshot", () => {
    expect(measuredSessionUsage(viewOf([events]))).toEqual({
      inputTokens: 115,
      outputTokens: 12,
      costUsd: 0.025,
    });
    const reported: Fact = {
      type: "usage.recorded",
      data: {
        kind: "tool",
        owner: { callId: "lookup" },
        usage: { ...searchUsage, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    };
    expect(measuredSessionUsage(viewOf([events, [reported]]))).toEqual({
      inputTokens: 115,
      outputTokens: 12,
      costUsd: 0.025,
    });
  });

  it("adds the fee of a direct Exa call without adding model tokens", () => {
    const direct: Fact[] = [
      {
        type: "call.requested",
        scope,
        data: {
          callId: "direct",
          owner: { runId: scope.runId },
          capability: { kind: "tool", name: "exa_search" },
          input: { query: "public revenue" },
        },
      },
      {
        type: "call.settled",
        scope,
        data: {
          callId: "direct",
          outcome: "completed",
          output: {
            searchUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0.007 },
          },
        },
      },
    ];
    const mixed = measuredSessionUsage(viewOf([events, direct]));
    expect(mixed.inputTokens).toBe(115);
    expect(mixed.outputTokens).toBe(12);
    expect(mixed.costUsd).toBeCloseTo(0.032, 8);
  });

  it("keeps a mixed-price session unknown when a model run has no reported cost", () => {
    const unpriced: Fact[] = [
      {
        type: "model.requested",
        data: { runId: "another", owner: { turnId: scope.turnId } },
      },
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { runId: "another" },
          usage: {
            inputTokens: 20,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      },
    ];
    expect(measuredSessionUsage(viewOf([events, unpriced]))).toEqual({
      inputTokens: 135,
      outputTokens: 14,
      costUsd: null,
    });
  });
});
