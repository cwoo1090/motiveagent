import { wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { DynamicContext } from "eve";
import type { CallOutcome, JsonValue } from "eve/events";
import { describe, expect, it } from "vitest";
import { researchWorkerToolChoice } from "@agent/lib/research-worker-tool-choice";
import { dynamicContextFor } from "@tests/helpers/dynamic";
import { viewOf } from "@tests/helpers/session-view";

const results = [{ url: "https://example.com/filing" }];

function worker({
  authenticator = "chat-task-worker",
  channel = "channel:chat-task",
  comparison = false,
  turnId = "turn-1",
  name = "exa_search",
  input = {},
  output = { status: "completed", results },
  outcome = "completed",
}: {
  authenticator?: string;
  channel?: DynamicContext["channel"]["kind"];
  comparison?: boolean;
  turnId?: string;
  name?: string;
  input?: JsonValue;
  output?: JsonValue;
  outcome?: CallOutcome;
} = {}) {
  const runId = "run-1";
  const callId = "call-1";
  return dynamicContextFor({
    channel: { kind: channel, metadata: {} },
    auth: {
      current: {
        principalId: "user-1",
        principalType: "user",
        authenticator,
        attributes: {
          chatTaskId: "task",
          chatTaskRevision: "2",
          ...(comparison && { sourceComparison: "true" }),
        },
      },
      initiator: null,
    },
    view: viewOf([
      [
        { type: "model.requested", data: { runId, owner: { turnId } } },
        {
          type: "call.requested",
          scope: { runId, turnId },
          data: {
            callId,
            owner: { runId },
            capability: { kind: "tool", name },
            input,
          },
        },
        {
          type: "call.settled",
          scope: { runId, turnId },
          data: { callId, outcome, output },
        },
      ],
    ]),
  });
}

describe("delegated research worker tool choice", () => {
  it.each<NonNullable<Parameters<typeof worker>[0]>>([
    { turnId: "previous-turn" },
    { authenticator: "better-auth" },
    { channel: "channel:eve" },
    { channel: "channel:schedule", authenticator: "scheduled-worker" },
    { comparison: true },
    { outcome: "failed" as const },
    { output: { status: "unavailable", results } },
    { output: { status: "completed", results: [] } },
    { name: "web_fetch", output: { content: " " } },
    { name: "get_investor_flow", output: { status: "available", records: [] } },
    {
      name: "get_sector_performance",
      output: { status: "available", changePercent: null },
    },
    { name: "unrelated_tool" },
  ])("keeps automatic choice for %j", (options) => {
    expect(researchWorkerToolChoice(worker(options))).toEqual([]);
  });

  it("recognizes an actual original opened by a unique search only in this worker's revision", () => {
    const receiptId = "20261130000215";
    const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
    const doc = {
      receiptId,
      url,
      documentUrl: url,
      source: "opendart",
      retrievedAt: "2026-12-01T00:00:00Z",
      truncated: false,
      passages: ["계약금액 500억원"],
      fetchScope: { taskId: "task", revision: "2" },
    };
    const result = {
      status: "ok",
      page: 1,
      totalCount: 1,
      totalPages: 1,
      nextPage: null,
      items: [{ url, receiptId }],
      document: doc,
    };
    const name = "search_filings";
    const input = { readFocus: "계약" };
    expect(
      researchWorkerToolChoice(worker({ name, input, output: result }))
    ).toHaveLength(1);
    expect(
      researchWorkerToolChoice(worker({ name, input: {}, output: result }))
    ).toEqual([]);
    expect(
      researchWorkerToolChoice(
        worker({ name, input, output: { ...result, document: null } })
      )
    ).toEqual([]);
    expect(
      researchWorkerToolChoice(
        worker({
          name,
          input,
          output: {
            ...result,
            document: { ...doc, fetchScope: { taskId: "task", revision: "1" } },
          },
        })
      )
    ).toEqual([]);
  });

  it.each<NonNullable<Parameters<typeof worker>[0]>>([
    { name: "run_python", output: { status: "ok", result: 0 } },
    { name: "summarize_table", output: { status: "ok", result: { count: 0 } } },
    {
      name: "get_investor_flow",
      output: { status: "available", records: [{ date: "2026-11-30" }] },
    },
    {
      name: "get_sector_performance",
      output: { status: "available", changePercent: 0 },
    },
  ])(
    "lets the worker finish after a usable market result from $name",
    (options) => {
      expect(researchWorkerToolChoice(worker(options))).toHaveLength(1);
    }
  );

  it("continues the worker to its final tool after a chart is ready", () => {
    expect(
      researchWorkerToolChoice(
        worker({
          name: "create_price_chart",
          output: {
            status: "chart_ready",
            id: "ae94ee1e-71db-46f3-9572-c9ec00b0ca93",
          },
        })
      )
    ).toHaveLength(1);
  });

  const toolNames = ["finish-chat-task", "exa_search", "web_fetch"];
  const forced = { type: "tool", toolName: "web_fetch" } as const;
  it.each([
    { names: toolNames, choice: undefined, expected: { type: "required" } },
    {
      names: toolNames,
      choice: { type: "auto" } as const,
      expected: { type: "required" },
    },
    {
      names: toolNames,
      choice: { type: "none" } as const,
      expected: { type: "none" },
    },
    { names: toolNames, choice: forced, expected: forced },
    { names: ["finish-chat-task"], choice: undefined, expected: undefined },
    { names: ["exa_search"], choice: undefined, expected: undefined },
  ])(
    "passes the full menu to the model for %j",
    async ({ names, choice, expected }) => {
      const provider = new MockLanguageModelV4({
        doStream: { stream: new ReadableStream() },
      });
      const model = wrapLanguageModel({
        model: provider,
        middleware: researchWorkerToolChoice(worker()),
      });
      const tools = names.map((name) => ({
        type: "function" as const,
        name,
        inputSchema: { type: "object" as const },
      }));
      await model.doStream({ prompt: [], tools, toolChoice: choice });
      expect(provider.doStreamCalls[0]?.toolChoice).toEqual(expected);
      expect(provider.doStreamCalls[0]?.tools).toEqual(tools);
    }
  );
});
