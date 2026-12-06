import type {
  CallSettledData,
  ContentCompletedData,
  Fact,
  TurnSettledData,
} from "eve/events";
import type { HookContext } from "eve/hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as evidence from "@agent/lib/personal-note-evidence";
import * as chartDelivery from "@agent/lib/market-quotes/chart-delivery";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { deliverTelegramTaskResult } from "@agent/lib/telegram-task-delivery";
import completionHook from "@agent/hooks/chat-task-completion";
import { processPersonalMemoryCapture } from "@agent/lib/process-personal-memory";
import { materializeResearchCapture } from "@db/services/personal-memory-captures";
import { finishChatTask } from "@db/services/chat-tasks";
import { hookContextFor } from "@tests/helpers/hook-context";
import { viewOf } from "@tests/helpers/session-view";

vi.mock("@agent/lib/telegram-task-delivery", () => ({
  deliverTelegramTaskResult: vi
    .fn<typeof deliverTelegramTaskResult>()
    .mockResolvedValue("delivered"),
}));
vi.mock("@agent/lib/process-personal-memory", () => ({
  processPersonalMemoryCapture: vi.fn<typeof processPersonalMemoryCapture>(),
}));
vi.mock("@db/services/personal-memory-captures", () => ({
  materializeResearchCapture: vi.fn<typeof materializeResearchCapture>(),
}));
vi.mock("@db/services/chat-tasks", () => ({
  chatTaskChannel: "channel:chat-task",
  finishChatTask: vi.fn<typeof finishChatTask>(),
}));

const taskId = "00000000-0000-4000-8000-000000000001";
const chartId = "00000000-0000-4000-8000-000000000002";
const caller = {
  attributes: {
    chatTaskId: taskId,
    chatTaskRevision: "2",
    workspaceId: "workspace-0",
  },
  authenticator: "chat-task-worker",
  principalId: "user_0",
  principalType: "user",
} as const;
const worker = {
  scope: {
    workspaceId: caller.attributes.workspaceId,
    userId: caller.principalId,
  },
  sessionId: "test-session",
};
const scope = { runId: "run_0", turnId: "turn_0" };
const answer = {
  answer: "The earnings release reports data center revenue growth.",
  followUp: "Compare the previous quarter?",
};
const progress: ContentCompletedData = {
  kind: "text",
  partId: "part_0",
  phase: "reply",
  runId: scope.runId,
  value: "이제 실적 발표 원문을 찾아볼게요.",
};

function toolCall(
  output: CallSettledData["output"] = answer,
  name = "finish-chat-task",
  outcome: CallSettledData["outcome"] = "completed",
  callId = "call_0"
): Fact[] {
  return [
    {
      type: "call.requested",
      scope,
      data: {
        callId,
        capability: { kind: "tool", name },
        owner: { runId: scope.runId },
      },
    },
    { type: "call.started", scope, data: { callId } },
    { type: "call.settled", scope, data: { callId, outcome, output } },
  ];
}

async function settle({
  calls = [],
  part,
  retry = false,
  settlement = { outcome: "completed" },
  laterRun = false,
  comparisonScope,
  telegram,
  extraAttributes,
}: {
  calls?: Fact[];
  part?: ContentCompletedData;
  retry?: boolean;
  settlement?: Omit<TurnSettledData, "turnId">;
  laterRun?: boolean;
  comparisonScope?: string;
  telegram?: boolean;
  extraAttributes?: Record<string, string>;
} = {}) {
  const { turnId, runId } = scope;
  const deliveryId = "delivery_0";
  const source = {
    channel: "chat-task",
    ...(retry && { hook: "chat-task-completion" }),
  };
  const event = {
    type: "turn.settled",
    scope: { turnId },
    data: { turnId, ...settlement, reply: part ? [part.partId] : [] },
  } as const;
  const facts: Fact[] = [
    { type: "delivery.admitted", data: { deliveryId, source } },
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId }, follows: null },
    },
    { type: "delivery.consumed", data: { deliveryId, turnId, parts: [] } },
    { type: "model.requested", data: { runId, owner: { turnId } } },
    ...calls,
  ];
  if (part) facts.push({ type: "content.completed", scope, data: part });
  facts.push({
    type: "model.settled",
    data: {
      runId,
      outcome: "completed",
      finishReason: calls.length ? "tool-calls" : "stop",
    },
  });
  if (laterRun) {
    facts.push(
      { type: "model.requested", data: { runId: "run_1", owner: { turnId } } },
      {
        type: "model.settled",
        data: { runId: "run_1", outcome: "completed", finishReason: "stop" },
      }
    );
  }
  const continueTurn = vi
    .fn<HookContext<"turn.settled">["continue"]>()
    .mockReturnValue({ queued: true });
  const handler = completionHook.events["turn.settled"];
  if (!handler) throw new Error("Missing chat task completion hook");
  const owner = telegram
    ? {
        ...caller,
        principalId: "telegram:42",
        attributes: {
          ...caller.attributes,
          conversationChannel: "telegram",
          workspaceId: accessScopeForUser("telegram:42").workspaceId,
        },
      }
    : caller;
  const scoped = comparisonScope
    ? {
        ...owner,
        attributes: {
          ...owner.attributes,
          comparisonScope,
          sourceComparison: "true",
        },
      }
    : owner;
  const principal = extraAttributes
    ? { ...scoped, attributes: { ...scoped.attributes, ...extraAttributes } }
    : scoped;
  await handler(
    event,
    hookContextFor({
      auth: { current: principal, initiator: principal },
      channel: { kind: "channel:chat-task", metadata: {} },
      continueTurn,
      turnId,
      view: viewOf([...facts, event].map((fact) => [fact])),
    })
  );
  return continueTurn;
}

it.each([false, true])(
  "persists the worker's issued comparison with the complete final text (Telegram: %s)",
  async (telegram) => {
    const imageId = "850cb668-928b-49e8-9701-fd0730305100";
    await settle({
      telegram,
      calls: [
        ...toolCall(
          { comparisonImageId: imageId },
          "prepare_comparison_image",
          "completed",
          "image"
        ),
        ...toolCall(answer),
      ],
    });
    expect(finishChatTask).toHaveBeenCalledWith(
      taskId,
      2,
      "completed",
      answer.answer,
      answer.followUp,
      expect.objectContaining({ comparisonImageId: imageId })
    );
  }
);
describe("chat task delivery", () => {
  it("carries the issued image across a corrective delivery only for the same assignment and revision", async () => {
    const recovery = await settle({
      calls: [
        ...toolCall(
          { comparisonImageId: chartId },
          "prepare_comparison_image",
          "completed",
          "figure-call"
        ),
        ...toolCall(answer),
      ],
      laterRun: true,
    });
    const stamp = {
      comparisonTaskRevision: taskId + ":2",
      comparisonCallId: "figure-call",
    };
    expect(recovery).toHaveBeenCalledWith(
      expect.stringContaining("already queued"),
      { auth: { ...caller, attributes: { ...caller.attributes, ...stamp } } }
    );
    await settle({
      calls: toolCall(answer),
      retry: true,
      extraAttributes: stamp,
    });
    expect(finishChatTask).toHaveBeenLastCalledWith(
      taskId,
      2,
      "completed",
      answer.answer,
      answer.followUp,
      expect.objectContaining({ comparisonCallId: "figure-call" })
    );
    await settle({
      calls: toolCall(answer),
      retry: true,
      extraAttributes: { ...stamp, comparisonTaskRevision: taskId + ":1" },
    });
    expect(vi.mocked(finishChatTask).mock.lastCall?.[5]).not.toHaveProperty(
      "comparisonCallId"
    );
    await settle({ calls: toolCall(answer), extraAttributes: stamp });
    expect(vi.mocked(finishChatTask).mock.lastCall?.[5]).not.toHaveProperty(
      "comparisonCallId"
    );
  });

  it("publishes a sole chart-only receipt for its active worker revision", async () => {
    vi.spyOn(chartDelivery, "isCreatedPriceChart").mockReturnValue(true);
    const output = {
      status: "chart_ready",
      delivery: "chart_only",
      text: "Chart caption",
      id: chartId,
    };
    const single = toolCall(output, "create_price_chart");
    await settle({ calls: single });
    expect(finishChatTask).toHaveBeenCalledWith(
      taskId,
      2,
      "completed",
      output.text,
      null,
      { ...worker, chartId, completedSources: [] }
    );
  });

  it("withholds a direct chart when the worker revision no longer owns its issuance", async () => {
    vi.spyOn(chartDelivery, "isCreatedPriceChart").mockReturnValue(false);
    const output = {
      status: "chart_ready",
      delivery: "chart_only",
      text: "old chart",
      id: chartId,
    };
    const resume = await settle({
      calls: toolCall(output, "create_price_chart"),
    });
    expect(resume).toHaveBeenCalled();
    expect(finishChatTask).not.toHaveBeenCalled();
  });

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { stage: "initial", retry: false },
    { stage: "corrective", retry: true },
  ])(
    "delivers a $stage turn's final answer and follow-up",
    async ({ retry }) => {
      const continuation = await settle({ calls: toolCall(), retry });
      expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
        taskId,
        2,
        "completed",
        answer.answer,
        answer.followUp,
        { ...worker, completedSources: [] }
      );
      expect(continuation).not.toHaveBeenCalled();
      expect(materializeResearchCapture).not.toHaveBeenCalled();
    }
  );

  it.each(["completed", "failed", "cancelled"] as const)(
    "notifies the Telegram sender after the %s outcome is stored",
    async (outcome) => {
      await settle({
        calls: outcome === "completed" ? toolCall() : [],
        telegram: true,
        settlement: { outcome },
      });
      expect(deliverTelegramTaskResult).toHaveBeenCalledExactlyOnceWith(
        accessScopeForUser("telegram:42"),
        taskId,
        2
      );
      expect(finishChatTask).toHaveBeenCalledBefore(
        vi.mocked(deliverTelegramTaskResult)
      );
      expect(materializeResearchCapture).not.toHaveBeenCalled();
    }
  );

  it("still publishes the original research answer if its optional citation extraction fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(evidence, "captureWorkerPublicSources").mockImplementationOnce(
      () => {
        throw new Error("Unreadable citation");
      }
    );
    const continuation = await settle({ calls: toolCall() });
    expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
      taskId,
      2,
      "completed",
      answer.answer,
      answer.followUp,
      { ...worker, completedSources: [] }
    );
    expect(materializeResearchCapture).not.toHaveBeenCalled();
    expect(continuation).not.toHaveBeenCalled();
  });

  const computed = {
    status: "answer_ready",
    snapshot_id: chartId,
    scope: { taskId, revision: "2" },
    ...answer,
  };
  it.each(["run_python", "summarize_table"])(
    "delivers a final isolated %s call through the registered worker",
    async (name) => {
      const continuation = await settle({ calls: toolCall(computed, name) });
      expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
        taskId,
        2,
        "completed",
        answer.answer,
        answer.followUp,
        { ...worker, completedSources: [] }
      );
      expect(continuation).not.toHaveBeenCalled();
    }
  );
  it.each([
    {
      name: "mixed sibling",
      calls: [
        ...toolCall(computed, "run_python"),
        ...toolCall({ status: "available" }, "web_fetch", "completed", "other"),
      ],
    },
    {
      name: "finish alongside its prerequisite computation",
      calls: [
        ...toolCall(computed, "run_python"),
        ...toolCall(answer, "finish-chat-task", "completed", "other"),
      ],
    },
    {
      name: "another model round",
      calls: toolCall(computed, "run_python"),
      laterRun: true,
    },
    {
      name: "wrong task",
      calls: toolCall(
        { ...computed, scope: { taskId: chartId, revision: "2" } },
        "run_python"
      ),
    },
    {
      name: "steered revision",
      calls: toolCall(
        { ...computed, scope: { taskId, revision: "1" } },
        "summarize_table"
      ),
    },
    {
      name: "unsuccessful code",
      calls: toolCall({ status: "error" }, "run_python"),
    },
    { name: "unattested tool", calls: toolCall(computed, "web_fetch") },
    {
      name: "source comparison",
      calls: toolCall(computed, "summarize_table"),
      comparisonScope: "none",
    },
  ])("continues normal completion for $name", async (options) => {
    const continuation = await settle(options);
    expect(finishChatTask).not.toHaveBeenCalled();
    expect(continuation).toHaveBeenCalledOnce();
  });

  it("continues parallel terminal computations with scoped snapshot previews and disables a repeated terminal batch", async () => {
    const second = {
      ...computed,
      snapshot_id: taskId,
      answer: "Second verified answer",
    };
    const continuation = await settle({
      retry: true,
      calls: [
        ...toolCall(computed, "run_python"),
        ...toolCall(second, "summarize_table", "completed", "other"),
      ],
    });
    expect(finishChatTask).not.toHaveBeenCalled();
    expect(continuation).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(second.answer),
      {
        auth: {
          ...caller,
          attributes: {
            ...caller.attributes,
            finishParallelCalculations: "true",
          },
        },
      }
    );
  });

  it.each([
    "eligible",
    "no note selected",
    "staging unavailable",
    "processing unavailable",
  ])("publishes before attempting research memory (%s)", async (outcome) => {
    const target = {
      scope: worker.scope,
      scopeKey: "notes",
      sessionId: worker.sessionId,
      turnId: `worker-result:${taskId}:2`,
    };
    const warning = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    if (outcome === "staging unavailable")
      vi.mocked(materializeResearchCapture).mockRejectedValueOnce(
        new Error("staging failure")
      );
    else
      vi.mocked(materializeResearchCapture).mockResolvedValueOnce(
        outcome === "no note selected" ? undefined : target
      );
    if (outcome === "processing unavailable")
      vi.mocked(processPersonalMemoryCapture).mockRejectedValueOnce(
        new Error("processing failure")
      );
    const url = "https://issuer.example/filings/q4";
    const text = "Binding purchase orders rose 12% in the quarter.";
    const result = {
      answer: `[Current filing](${url}) confirms new orders.`,
      followUp: null,
    };
    await settle({
      calls: [
        {
          type: "call.requested",
          scope,
          data: {
            callId: "source",
            owner: { runId: scope.runId },
            capability: { kind: "tool", name: "web_fetch" },
            input: { url },
          },
        },
        { type: "call.started", scope, data: { callId: "source" } },
        {
          type: "call.settled",
          scope,
          data: {
            callId: "source",
            outcome: "completed",
            output: {
              url,
              content: text,
              contentType: "text/plain",
              truncated: false,
              fetchScope: { taskId, revision: "2" },
            },
          },
        },
        ...toolCall(result),
      ],
    });
    expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
      taskId,
      2,
      "completed",
      result.answer,
      null,
      {
        ...worker,
        completedSources: [
          expect.objectContaining({
            sessionId: worker.sessionId,
            sourceId: "call:source",
            text,
            url,
          }),
        ],
      }
    );
    expect(materializeResearchCapture).toHaveBeenCalledExactlyOnceWith(
      worker.scope,
      { taskId, taskRevision: 2, workerSessionId: worker.sessionId }
    );
    expect(finishChatTask).toHaveBeenCalledBefore(
      vi.mocked(materializeResearchCapture)
    );
    const processExpected =
      outcome === "eligible" || outcome === "processing unavailable";
    expect(vi.mocked(processPersonalMemoryCapture).mock.calls).toEqual(
      processExpected ? [[target]] : []
    );
    expect(warning).toHaveBeenCalledTimes(
      outcome.endsWith("unavailable") ? 1 : 0
    );
  });

  it("preserves a structured reply from an older worker", async () => {
    await settle({ part: { ...progress, kind: "result", value: answer } });
    expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
      taskId,
      2,
      "completed",
      answer.answer,
      answer.followUp,
      { ...worker, completedSources: [] }
    );
  });

  it("delivers a verified chart with the completed answer", async () => {
    const check = vi
      .spyOn(chartDelivery, "isCreatedPriceChart")
      .mockReturnValue(true);
    await settle({ calls: toolCall({ ...answer, chartId }) });
    expect(check.mock.calls[0]?.[0]).toBe(chartId);
    expect(check.mock.calls[0]?.[1].session.auth.current).toBe(caller);
    expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
      taskId,
      2,
      "completed",
      answer.answer,
      answer.followUp,
      { ...worker, completedSources: [], chartId }
    );
  });

  it("withholds a chart superseded before the turn settled", async () => {
    vi.spyOn(chartDelivery, "isCreatedPriceChart").mockReturnValue(false);
    const continuation = await settle({
      calls: toolCall({ ...answer, chartId }),
    });
    expect(continuation).toHaveBeenCalledOnce();
    expect(finishChatTask).not.toHaveBeenCalled();
  });

  it("rejects a chart embedded in an unverified legacy result", async () => {
    const continuation = await settle({
      part: { ...progress, kind: "result", value: { ...answer, chartId } },
    });
    expect(continuation).toHaveBeenCalledOnce();
    expect(finishChatTask).not.toHaveBeenCalled();
  });

  it("requires a verified finish call for a scoped comparison even if Eve supplies a result", async () => {
    const continuation = await settle({
      comparisonScope: JSON.stringify({
        subjects: [{ subject: "AMD", periods: ["Q-0", "Q-1"] }],
      }),
      part: { ...progress, kind: "result", value: answer },
    });
    expect(finishChatTask).not.toHaveBeenCalled();
    expect(continuation).toHaveBeenCalledOnce();
  });

  it("continues a progress-only reply with the same task revision and identity", async () => {
    const continuation = await settle({ part: progress });
    expect(continuation).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      auth: caller,
    });
    expect(finishChatTask).not.toHaveBeenCalled();
  });

  it.each([
    { label: "unrelated tool", calls: toolCall(answer, "get_market_quote") },
    { label: "incomplete tool output", calls: toolCall({ answer: "" }) },
    {
      label: "interrupted tool",
      calls: toolCall(answer, "finish-chat-task", "interrupted"),
    },
    { label: "old tool call", calls: toolCall(), laterRun: true },
    {
      label: "interrupted legacy result",
      part: {
        ...progress,
        kind: "result",
        value: answer,
        interrupted: true,
      } as const,
    },
  ])("withholds $label from delivery", async (options) => {
    await settle(options);
    expect(finishChatTask).not.toHaveBeenCalled();
  });

  it("fails the corrective turn if it still only promises more work", async () => {
    const continuation = await settle({ retry: true, part: progress });
    expect(continuation).not.toHaveBeenCalled();
    expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
      taskId,
      2,
      "failed",
      null,
      null,
      worker
    );
  });

  it.each(["OUTPUT_SCHEMA_NOT_FULFILLED", "MODEL_CALL_FAILED"])(
    "keeps a %s failure terminal despite existing prose",
    async (code) => {
      const continuation = await settle({
        settlement: {
          outcome: "failed",
          error: { code, message: "Turn failed" },
        },
        part: progress,
      });
      expect(continuation).not.toHaveBeenCalled();
      expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
        taskId,
        2,
        "failed",
        null,
        null,
        worker
      );
    }
  );

  it("keeps cancellation terminal", async () => {
    const continuation = await settle({
      settlement: { outcome: "cancelled" },
      calls: toolCall(),
    });
    expect(continuation).not.toHaveBeenCalled();
    expect(finishChatTask).toHaveBeenCalledExactlyOnceWith(
      taskId,
      2,
      "cancelled",
      null,
      null,
      worker
    );
  });
});
