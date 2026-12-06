import type { Delivery } from "eve/sessions";
import type * as EveTools from "eve/tools";
import { admitTelegramResearchTask } from "@agent/lib/chat-task-dispatch";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  deliverTelegramTaskAcknowledgement,
  deliverTelegramTaskResult,
} from "@agent/lib/telegram-task-delivery";
import {
  getPendingTelegramTaskDispatch,
  isTelegramTaskWorkerActive,
} from "@db/services/telegram-task-delivery";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";
import { readTaskAnalysisForHandoff } from "@db/services/analysis-snapshots";
import type { chatTaskOrigin } from "@agent/lib/chat-task-origin";
import {
  createChatTask,
  failChatTaskDispatch,
  type finishChatTask,
  getChatTaskContext,
  hasDispatchedChatTask,
  reviseChatTask,
  setChatTaskSession,
} from "@db/services/chat-tasks";
import {
  chatTaskGroupHandoffInputSchema,
  chatTaskGroupHandoffHistorySchema,
  chatTaskHandoffInputSchema,
  chatTaskHandoffHistorySchema,
  immediateAnswerInputSchema,
} from "@shared/chat/message-delivery";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import chatTasks from "@agent/tools/chat-tasks";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);
const getOrigin = vi.hoisted(() => vi.fn<typeof chatTaskOrigin.get>());
vi.mock("@agent/lib/chat-task-origin", () => ({
  chatTaskOrigin: { get: getOrigin },
}));
vi.mock("@shared/environment/internal-agent-request", () => ({
  stopChatTaskWorker: vi.fn<typeof stopChatTaskWorker>(),
}));
vi.mock(import("@db/services/analysis-snapshots"), () => ({
  readTaskAnalysisForHandoff: vi.fn<typeof readTaskAnalysisForHandoff>(),
}));
vi.mock(import("@agent/lib/telegram-task-delivery"), () => ({
  deliverTelegramTaskAcknowledgement:
    vi.fn<typeof deliverTelegramTaskAcknowledgement>(),
  deliverTelegramTaskResult: vi.fn<typeof deliverTelegramTaskResult>(),
}));
vi.mock(import("@db/services/telegram-task-delivery"), () => ({
  getPendingTelegramTaskDispatch:
    vi.fn<typeof getPendingTelegramTaskDispatch>(),
  isTelegramTaskWorkerActive: vi.fn<typeof isTelegramTaskWorkerActive>(),
}));
vi.mock("@db/services/chat-tasks", () => ({
  createChatTask: vi.fn<typeof createChatTask>(),
  failChatTaskDispatch: vi.fn<typeof failChatTaskDispatch>(),
  finishChatTask: vi.fn<typeof finishChatTask>(),
  getChatTaskContext: vi.fn<typeof getChatTaskContext>(),
  hasDispatchedChatTask: vi.fn<typeof hasDispatchedChatTask>(),
  reviseChatTask: vi.fn<typeof reviseChatTask>(),
  setChatTaskSession: vi.fn<typeof setChatTaskSession>(),
}));

const original = "17×23도 계산해 주고, 그 회사 최신 실적을 원문으로 확인해 줘.";
const handoff = {
  title: "최근 실적 확인",
  assignment:
    "가장 최근 분기 실적을 회사 공시 원문에서 확인하고 링크를 제공해 줘.",
  context: "사용자가 말한 회사는 NVIDIA야.",
  acknowledgement: "NVIDIA의 최신 실적 공시를 확인할게요.",
  immediateAnswer: "17 × 23 = 391이에요.",
};
const task = {
  id: "00000000-0000-4000-8000-000000000001",
  workspaceId: "workspace-1",
  createdByUserId: "user-1",
  chatSessionId: "test-session",
  originMessageId: "delivery-1:user",
  originText: original,
  memoryHandoff: null,
  groupOriginMessageId: null,
  taskKey: "primary",
  title: handoff.title,
  revision: 0,
  workerSessionId: null,
  status: "running",
  result: null,
  chartId: null,
  comparisonImageId: null,
  followUp: null,
  createdAt: new Date(),
  finishedAt: null,
} satisfies Awaited<ReturnType<typeof createChatTask>>;
const send = vi.fn<ReturnType<EveTools.ToolContext["to"]>["send"]>();
const context = {
  ...toolContextFor({
    auth: {
      current: {
        principalId: task.createdByUserId,
        principalType: "user",
        authenticator: "authjs",
        attributes: { workspaceId: task.workspaceId },
      },
      initiator: null,
    },
  }),
  to: vi.fn<EveTools.ToolContext["to"]>(() => ({ send })),
};
const tools = await evaluateDynamic(
  chatTasks,
  dynamicContextFor({ auth: context.session.auth })
);
const start = dynamicTool(tools, "start-chat-task");
const immediate = dynamicTool(tools, "send-immediate-answer");
const group = dynamicTool(tools, "start-chat-tasks");

describe("chat task handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createChatTask).mockResolvedValue(task);
    vi.mocked(setChatTaskSession).mockResolvedValue("running");
    getOrigin.mockReturnValue({
      messageId: task.originMessageId,
      turnId: context.session.turn.id,
      text: original,
      memorySource: {
        sourceId: "message:delivery-1",
        observedAt: "2026-12-01T01:00:00Z",
      },
    });
    send.mockResolvedValue({
      sessionId: "worker-session",
      deliveryId: "worker-delivery",
      result: vi.fn<Delivery["result"]>(),
      stream: vi.fn<Delivery["stream"]>(),
    });
  });

  it("sends only the delegated work and relevant context, linked to the original turn", async () => {
    const result = await start.execute(
      chatTaskHandoffInputSchema.parse(handoff),
      context
    );
    if (!(start.endsTurn instanceof Function))
      throw new Error("Expected a terminal tool that permits sibling calls.");
    expect(await start.endsTurn(result)).toBe(true);
    expect(createChatTask).toHaveBeenCalledTimes(1);
    expect(readTaskAnalysisForHandoff).not.toHaveBeenCalled();
    const [scope, record] = vi.mocked(createChatTask).mock.calls[0] ?? [];
    expect(scope).toEqual({
      userId: task.createdByUserId,
      workspaceId: task.workspaceId,
    });
    expect(record).toMatchObject({
      chatSessionId: context.session.id,
      originMessageId: task.originMessageId,
      originText: original,
      revision: 0,
      title: handoff.title,
      memoryHandoff: {
        userSource: {
          kind: "user_message",
          sessionId: context.session.id,
          sourceId: "message:delivery-1",
          observedAt: "2026-12-01T01:00:00Z",
          text: original,
        },
      },
    });
    expect(record?.taskKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(record?.memoryHandoff?.query).toContain(handoff.assignment);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(handoff.assignment),
      expect.objectContaining({
        idempotencyKey: `${task.id}:0`,
        turnPolicy: "queue",
      })
    );
    const prompt = send.mock.calls[0]?.[0];
    expect(prompt).toContain(handoff.context);
    expect(prompt).not.toContain(original);
    expect(prompt).not.toContain("17");
    expect(prompt).not.toContain(handoff.immediateAnswer);
    expect(setChatTaskSession).toHaveBeenCalledExactlyOnceWith(
      task.id,
      "worker-session",
      { revision: task.revision }
    );
  });

  const compared = {
    subjects: [{ subject: "NVIDIA", periods: ["Q-0", "Q-1"] }],
    includeDrivers: true,
  };
  it("passes the declared subject and periods only to their assigned worker", async () => {
    await start.execute(
      chatTaskHandoffInputSchema.parse({
        ...handoff,
        sourceComparison: compared,
      }),
      context
    );
    const attributes = send.mock.calls[0]?.[1]?.auth?.attributes;
    expect(attributes).toMatchObject({
      workspaceId: task.workspaceId,
      sourceComparison: "true",
      comparisonScope: JSON.stringify(compared),
    });
  });
  it("reads old yes/no comparison handoffs while new tools require declared cells", () => {
    for (const flag of [true, false]) {
      const legacy = { ...handoff, sourceComparison: flag };
      expect(chatTaskHandoffHistorySchema.safeParse(legacy).success).toBe(true);
      expect(chatTaskHandoffInputSchema.safeParse(legacy).success).toBe(false);
    }
    const oldMetricScope = {
      subjects: [{ subject: "A", periods: ["2025-Q2", "2026-Q2"] }],
      percentagePointMetric: "Customer retention",
    };
    const oldScopedHandoff = { ...handoff, sourceComparison: oldMetricScope };
    expect(
      chatTaskHandoffHistorySchema.safeParse(oldScopedHandoff).success
    ).toBe(true);
    expect(chatTaskHandoffInputSchema.safeParse(oldScopedHandoff).success).toBe(
      false
    );
    const oldGroup = {
      acknowledgement: "Working",
      assignments: [
        { title: "A", assignment: "First", sourceComparison: true },
        { title: "B", assignment: "Second" },
      ],
    };
    expect(chatTaskGroupHandoffHistorySchema.safeParse(oldGroup).success).toBe(
      true
    );
    expect(chatTaskGroupHandoffInputSchema.safeParse(oldGroup).success).toBe(
      false
    );
  });

  it("delivers an independent answer immediately and ends only after its worker handoff", async () => {
    const input = immediateAnswerInputSchema.parse({
      text: handoff.immediateAnswer,
    });
    expect(immediate.inputSchema).toBe(immediateAnswerInputSchema);
    const answer = await immediate.execute(input, context);
    expect(answer).toEqual({
      text: handoff.immediateAnswer,
      originMessageId: task.originMessageId,
      revision: task.revision,
    });
    expect(send).not.toHaveBeenCalled();
    expect(hasDispatchedChatTask).not.toHaveBeenCalled();
    if (!(immediate.endsTurn instanceof Function))
      throw new Error("Expected a handoff-dependent turn boundary.");
    vi.mocked(hasDispatchedChatTask).mockResolvedValueOnce(false);
    expect(await immediate.endsTurn(answer)).toBe(false);
    expect(hasDispatchedChatTask).toHaveBeenCalledExactlyOnceWith(
      { userId: task.createdByUserId, workspaceId: task.workspaceId },
      task.chatSessionId,
      task.originMessageId,
      task.revision
    );
    const receipt = await immediate.toModelOutput?.(answer);
    expect(receipt).toHaveProperty("type", "text");
    expect(receipt).toHaveProperty(
      "value",
      expect.stringContaining("call start-chat-task")
    );

    await start.execute(
      {
        assignment: handoff.assignment,
        acknowledgement: handoff.acknowledgement,
      },
      context
    );
    expect(setChatTaskSession).toHaveBeenCalledOnce();
    vi.mocked(hasDispatchedChatTask).mockResolvedValueOnce(true);
    expect(await immediate.endsTurn(answer)).toBe(true);
  });

  it("requires the current originating message before emitting an independent answer", () => {
    getOrigin.mockReturnValue({
      messageId: "previous:user",
      turnId: "previous-turn",
      text: original,
    });
    expect(() =>
      immediate.execute({ text: handoff.immediateAnswer }, context)
    ).toThrow("An originating user message is required.");
  });

  it("accepts only substantive answer text in the early call", () => {
    for (const invalid of [
      { text: " " },
      { text: "a".repeat(20_001) },
      { text: handoff.immediateAnswer, assignment: handoff.assignment },
    ]) {
      expect(immediateAnswerInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("forwards a standalone request verbatim without generating a second assignment", async () => {
    const request =
      "Compare the two releases using the same quarter, units and cited numbers.";
    getOrigin.mockReturnValue({
      turnId: context.session.turn.id,
      messageId: task.originMessageId,
      text: request,
    });
    vi.mocked(createChatTask).mockResolvedValue(task);
    await start.execute(
      chatTaskHandoffInputSchema.parse({
        acknowledgement: "I'll check both releases.",
      }),
      context
    );
    expect(send.mock.calls[0]?.[0]).toContain(JSON.stringify(request));
    const key = vi.mocked(createChatTask).mock.calls[0]?.[1].taskKey;
    await start.execute(
      chatTaskHandoffInputSchema.parse({
        acknowledgement: "Checking.",
        assignment: request,
      }),
      context
    );
    expect(key).toMatch(/^[a-f0-9]{64}$/u);
    expect(vi.mocked(createChatTask).mock.calls[1]?.[1].taskKey).toBe(key);
  });

  it("requires an assignment for a mixed handoff and a substantive immediate answer", () => {
    expect(start.inputSchema).toBe(chatTaskHandoffInputSchema);
    for (const invalid of [
      { ...handoff, assignment: undefined },
      { ...handoff, assignment: " " },
      { ...handoff, immediateAnswer: " " },
      { ...handoff, title: " " },
    ]) {
      expect(chatTaskHandoffInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("requires the attachment details when a message combines text and files", async () => {
    getOrigin.mockReturnValue({
      turnId: context.session.turn.id,
      messageId: task.originMessageId,
      text: "Compare the attached tables",
      hasFiles: true,
    });
    await expect(
      start.execute(
        chatTaskHandoffInputSchema.parse({ acknowledgement: "Checking." }),
        context
      )
    ).rejects.toThrow("attachments");
    expect(createChatTask).not.toHaveBeenCalled();
  });

  it.each([
    {
      assignment: "NVIDIA와\n  AMD의 분기 실적 비교",
      title: "NVIDIA와 AMD의 분기 실적 비교",
      immediateAnswer: handoff.immediateAnswer,
    },
    {
      assignment: `${"가".repeat(98)}📊 최신 실적 분석`,
      title: `${"가".repeat(98)}…`,
      immediateAnswer: undefined,
    },
  ])(
    "derives the title from the assignment and dispatches its original wording",
    async ({ assignment, title, immediateAnswer }) => {
      vi.mocked(createChatTask).mockResolvedValue({ ...task, title });
      const input = chatTaskHandoffInputSchema.parse({
        immediateAnswer,
        acknowledgement: handoff.acknowledgement,
        assignment,
      });
      await expect(start.execute(input, context)).resolves.toMatchObject({
        title,
      });
      expect(vi.mocked(createChatTask).mock.calls[0]?.[1].title).toBe(title);
      expect(send.mock.calls[0]?.[0]).toContain(JSON.stringify(assignment));
    }
  );

  describe("same-data follow-ups", () => {
    const previousTask = "01000111-0000-4000-8000-000000000001";
    const input = {
      ...handoff,
      assignment: "같은 자료에서 2024년 평균만 계산해줘.",
      reuse_task_id: previousTask,
    };
    const prior = {
      id: "01234567-1234-4000-8000-0123456789ab",
      taskId: previousTask,
      taskTitle: "Annual data",
      revision: 1,
      createdAt: "2026-12-01T09:00:00.000Z",
      code: 'summarize_table({"value_column":"VALUE","operations":["mean"]})',
      files: [
        {
          id: "ds_original",
          filename: "data.json",
          source: { url: "https://example.org/original.csv" },
        },
      ],
      sources: [
        {
          url: "https://example.org/release",
          passage: "The value in 2025 was 17.",
        },
      ],
      result: { mean: 17 },
    };
    it("prefetches the original file names, code and citations in one owned task lookup", async () => {
      vi.mocked(readTaskAnalysisForHandoff).mockResolvedValueOnce(prior);
      await start.execute(chatTaskHandoffInputSchema.parse(input), context);
      expect(readTaskAnalysisForHandoff).toHaveBeenCalledExactlyOnceWith(
        { workspaceId: task.workspaceId, userId: task.createdByUserId },
        context.session.id,
        previousTask
      );
      expect(send.mock.calls[0]?.[0]).toContain(
        JSON.stringify({
          task_id: previousTask,
          snapshot_id: prior.id,
          saved_at: prior.createdAt,
          code: prior.code,
          files: prior.files,
          sources: prior.sources,
          result: prior.result,
        })
      );
      expect(chatTaskHandoffHistorySchema.safeParse(input).success).toBe(true);
    });

    it("preserves the reference without truncating an oversized formula or source passage", async () => {
      vi.mocked(readTaskAnalysisForHandoff).mockResolvedValueOnce({
        ...prior,
        code: "long_saved_formula".repeat(1100),
      });
      await start.execute(chatTaskHandoffInputSchema.parse(input), context);
      expect(send.mock.calls[0]?.[0]).toContain(
        JSON.stringify({ task_id: previousTask, snapshot_id: prior.id })
      );
      expect(send.mock.calls[0]?.[0]).not.toContain("long_saved_formula");
    });

    it("keeps the complete inputs when only the prior result exceeds the handoff limit", async () => {
      vi.mocked(readTaskAnalysisForHandoff).mockResolvedValueOnce({
        ...prior,
        result: "overlong".repeat(1600),
      });
      await start.execute(chatTaskHandoffInputSchema.parse(input), context);
      expect(send.mock.calls[0]?.[0]).toContain(JSON.stringify(prior.code));
      expect(send.mock.calls[0]?.[0]).not.toContain("overlong");
    });

    it("leaves an ambiguous or missing calculation for scoped discovery", async () => {
      vi.mocked(readTaskAnalysisForHandoff).mockResolvedValueOnce(null);
      await start.execute(chatTaskHandoffInputSchema.parse(input), context);
      expect(send.mock.calls[0]?.[0]).toContain(
        JSON.stringify({ task_id: previousTask })
      );
      expect(send.mock.calls[0]?.[0]).not.toContain("snapshot_id");
    });

    it("can still dispatch and discover when the optional preload fails", async () => {
      vi.mocked(readTaskAnalysisForHandoff).mockRejectedValueOnce(
        new Error("Unavailable")
      );
      await start.execute(chatTaskHandoffInputSchema.parse(input), context);
      expect(send.mock.calls[0]?.[0]).toContain(
        JSON.stringify({ task_id: previousTask })
      );
    });

    it("does not re-read a snapshot after admission is recorded", async () => {
      vi.mocked(createChatTask).mockResolvedValueOnce({
        ...task,
        workerSessionId: "admitted",
      });
      await start.execute(chatTaskHandoffInputSchema.parse(input), context);
      expect(readTaskAnalysisForHandoff).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });
  });

  it("forwards the full original and its references for a legacy research-only call", async () => {
    const text = `Read this excerpt. ${"x".repeat(500)} Use only the attached report.`;
    getOrigin.mockReturnValue({
      messageId: task.originMessageId,
      turnId: context.session.turn.id,
      text,
    });
    await start.execute(
      chatTaskHandoffInputSchema.parse({
        acknowledgement: handoff.acknowledgement,
        title: handoff.title,
        context: handoff.context,
      }),
      context
    );
    expect(send.mock.calls[0]?.[0]).toContain(text);
    expect(send.mock.calls[0]?.[0]).toContain(handoff.context);
  });

  it("reports a rejected dispatch against the task linked to the original message", async () => {
    send.mockRejectedValueOnce(new Error("Worker unavailable"));
    await expect(start.execute(handoff, context)).rejects.toThrow(
      "Worker unavailable"
    );
    expect(failChatTaskDispatch).toHaveBeenCalledExactlyOnceWith(task.id, 0);
    expect(setChatTaskSession).not.toHaveBeenCalled();
  });

  it.each([
    { workerSessionId: "accepted-worker" },
    { revision: 1 },
    { status: "cancelled" as const },
  ])(
    "keeps an existing accepted, revised or terminal task on replay",
    async (existing) => {
      vi.mocked(createChatTask).mockResolvedValue({ ...task, ...existing });
      await start.execute(handoff, context);
      expect(send).not.toHaveBeenCalled();
    }
  );

  describe("independent assignments from one message", () => {
    const jobs = [
      {
        title: "AMD earnings",
        assignment: "Check AMD earnings",
        sourceComparison: { subjects: [{ subject: "AMD", periods: ["Q-0"] }] },
      },
      { title: "Samsung filings", assignment: "Check Samsung filings" },
    ] as const;
    const secondId = "00000000-0000-4000-8000-000000000002";
    const input = { assignments: jobs, acknowledgement: "두 건을 확인할게요." };

    it("admits workers independently and never waits for research results", async () => {
      const firstAdmission =
        Promise.withResolvers<Awaited<ReturnType<typeof send>>>();
      const workerReceipt = {
        sessionId: "second-worker",
        deliveryId: "admitted",
        result: vi.fn<Delivery["result"]>(),
        stream: vi.fn<Delivery["stream"]>(),
      };
      vi.mocked(createChatTask)
        .mockResolvedValueOnce({ ...task, title: jobs[0].title })
        .mockResolvedValueOnce({
          ...task,
          id: secondId,
          title: jobs[1].title,
        });
      send
        .mockReturnValueOnce(firstAdmission.promise)
        .mockResolvedValueOnce(workerReceipt);
      const pending = group.execute(input, context);
      await vi.waitFor(() => {
        expect(setChatTaskSession).toHaveBeenCalledWith(
          secondId,
          "second-worker",
          { revision: task.revision }
        );
      });
      expect(setChatTaskSession).not.toHaveBeenCalledWith(
        task.id,
        expect.anything(),
        expect.anything()
      );
      firstAdmission.resolve({ ...workerReceipt, sessionId: "first-worker" });
      const result = await pending;
      expect(result).toEqual({
        tasks: [
          { taskId: task.id, title: jobs[0].title, status: "running" },
          { taskId: secondId, title: jobs[1].title, status: "running" },
        ],
      });
      expect(send.mock.calls[0]?.[1]?.auth?.attributes.comparisonScope).toBe(
        JSON.stringify(jobs[0].sourceComparison)
      );
      expect(send.mock.calls[1]?.[1]?.auth?.attributes).not.toHaveProperty(
        "comparisonScope"
      );
      if (!(group.endsTurn instanceof Function))
        throw new Error("Missing group admission guard");
      expect(await group.endsTurn(result)).toBe(true);
      expect(workerReceipt.result).not.toHaveBeenCalled();
      for (const [index, { assignment }] of jobs.entries()) {
        expect(send.mock.calls[index]?.[0]).toContain(
          JSON.stringify(assignment)
        );
      }
      expect(
        send.mock.calls.map(([, options]) => options.idempotencyKey)
      ).toEqual([task.id + ":0", secondId + ":0"]);
    });

    it("keeps separate single assignments distinct and reuses them in a reordered batch replay", async () => {
      const ids = new Map<string | undefined, string>();
      vi.mocked(createChatTask).mockImplementation(async (_, record) => {
        const existing = ids.get(record.taskKey);
        const id = existing ?? (ids.size === 0 ? task.id : secondId);
        ids.set(record.taskKey, id);
        return {
          ...task,
          id,
          title: record.title,
          workerSessionId: existing ? "bound" : null,
        };
      });
      await Promise.all(
        jobs.map((job) =>
          start.execute(
            { ...job, acknowledgement: input.acknowledgement },
            context
          )
        )
      );
      await group.execute(
        {
          ...input,
          assignments: [
            { ...jobs[1], assignment: "  Check   Samsung filings  " },
            { ...jobs[0], title: "reworded title" },
          ],
        },
        context
      );
      expect(ids.size).toBe(2);
      expect(ids.has(undefined)).toBe(false);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("returns failed admission alongside an accepted sibling, without failing the sibling", async () => {
      vi.mocked(createChatTask)
        .mockResolvedValueOnce({ ...task, title: jobs[0].title })
        .mockResolvedValueOnce({
          ...task,
          id: secondId,
          title: jobs[1].title,
        });
      send.mockRejectedValueOnce(new Error("First worker unavailable"));
      const result = await group.execute(input, context);
      expect(result).toEqual({
        tasks: [
          { taskId: task.id, title: jobs[0].title, status: "failed" },
          { taskId: secondId, title: jobs[1].title, status: "running" },
        ],
      });
      expect(failChatTaskDispatch).toHaveBeenCalledExactlyOnceWith(task.id, 0);
      expect(setChatTaskSession).toHaveBeenCalledTimes(1);
      expect(setChatTaskSession).toHaveBeenCalledWith(
        secondId,
        "worker-session",
        { revision: task.revision }
      );
    });

    it("keeps an admitted worker running when its session binding is temporarily unavailable", async () => {
      vi.mocked(createChatTask)
        .mockResolvedValueOnce({ ...task, title: jobs[0].title })
        .mockResolvedValueOnce({
          ...task,
          id: secondId,
          title: jobs[1].title,
          workerSessionId: "bound",
        });
      vi.mocked(setChatTaskSession)
        .mockRejectedValueOnce(new Error("Connection lost"))
        .mockRejectedValueOnce(new Error("Connection unavailable"));
      const result = await group.execute(input, context);
      expect(result).toMatchObject({
        tasks: [
          {
            taskId: task.id,
            status: "running",
            retryAction: "confirm_handoff",
          },
          { taskId: secondId, status: "running" },
        ],
      });
      if (!(group.endsTurn instanceof Function))
        throw new Error("Missing group admission guard");
      expect(await group.endsTurn(result)).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(failChatTaskDispatch).not.toHaveBeenCalled();
    });

    it("allows the model to handle tasks that failed before a row could be registered", async () => {
      vi.mocked(createChatTask)
        .mockRejectedValueOnce(new Error("Could not register"))
        .mockResolvedValueOnce({
          ...task,
          id: secondId,
          title: jobs[1].title,
          status: "failed",
        });
      const result = await group.execute(input, context);
      expect(result).toEqual({
        tasks: [
          { taskId: null, title: jobs[0].title, status: "failed" },
          { taskId: secondId, title: jobs[1].title, status: "failed" },
        ],
      });
      if (!(group.endsTurn instanceof Function))
        throw new Error("Missing group admission guard");
      expect(await group.endsTurn(result)).toBe(false);
      expect(send).not.toHaveBeenCalled();
    });

    it("retries an unregistered sibling without sending its accepted peer again", async () => {
      vi.mocked(createChatTask)
        .mockResolvedValueOnce({ ...task, title: jobs[0].title })
        .mockRejectedValueOnce(new Error("Registration unavailable"))
        .mockResolvedValueOnce({
          ...task,
          title: jobs[0].title,
          workerSessionId: "first-worker",
        })
        .mockResolvedValueOnce({ ...task, id: secondId, title: jobs[1].title });
      const first = await group.execute(input, context);
      const retry = await group.execute(input, context);
      if (!(group.endsTurn instanceof Function))
        throw new Error("Missing group admission guard");
      expect(await group.endsTurn(first)).toBe(false);
      expect(await group.endsTurn(retry)).toBe(true);
      expect(
        send.mock.calls.map(([, options]) => options.idempotencyKey)
      ).toEqual([task.id + ":0", secondId + ":0"]);
    });

    it("rejects repeated or incomplete assignments before starting any worker", async () => {
      expect(
        chatTaskGroupHandoffInputSchema.safeParse({
          ...input,
          assignments: jobs.slice(0, 1),
        }).success
      ).toBe(false);
      await expect(
        group.execute(
          {
            ...input,
            assignments: [jobs[0], { ...jobs[0], title: "second title" }],
          },
          context
        )
      ).rejects.toThrow("different assignment");
      expect(createChatTask).not.toHaveBeenCalled();
    });
  });

  it("stops a worker admitted after the user cancelled its individual task", async () => {
    vi.mocked(setChatTaskSession).mockResolvedValueOnce("cancelled");
    await expect(start.execute(handoff, context)).resolves.toMatchObject({
      taskId: task.id,
      status: "cancelled",
    });
    expect(stopChatTaskWorker).toHaveBeenCalledExactlyOnceWith(task.id);
  });

  it.each([
    {
      assignment: "최근 공시의 두 영업이익률 차이를 계산해줘",
      selected: true,
      attribute: "true",
    },
    {
      assignment: "영업이익률 차이를 계산하고 장기 사업성도 설명해줘",
      selected: undefined,
      attribute: undefined,
    },
    {
      assignment: "이번 실적을 어떻게 해석하면 좋을까?",
      selected: false,
      attribute: undefined,
    },
  ])(
    "sends only the selected calculation mode for $assignment",
    async ({ assignment, selected, attribute }) => {
      const request = {
        acknowledgement: "공시를 확인할게요.",
        assignment,
        calculation_only: selected,
      };
      expect(chatTaskHandoffHistorySchema.safeParse(request).success).toBe(
        true
      );
      await start.execute(chatTaskHandoffInputSchema.parse(request), context);
      expect(send.mock.calls[0]?.[1]?.auth?.attributes.calculationOnly).toBe(
        attribute
      );
    }
  );

  it("reassesses bounded calculation effort for the current revision", async () => {
    vi.mocked(reviseChatTask).mockResolvedValue({ ...task, revision: 1 });
    const revise = dynamicTool(tools, "update-chat-task");
    await revise.execute(
      {
        taskId: task.id,
        prompt: "같은 자료에서 평균만 구해줘.",
        calculation_only: true,
      },
      context
    );
    expect(send.mock.calls[0]?.[1]?.auth?.attributes).toMatchObject({
      calculationOnly: "true",
      chatTaskRevision: "1",
    });
  });

  it("steers a correction in the same turn into the existing WebChat worker", async () => {
    const prompt = "발표 원문으로 확인해 줘.";
    const acknowledgement = "네, 발표 원문을 직접 확인해 볼게요.";
    getOrigin.mockReturnValue({
      messageId: "correction:user",
      turnId: context.session.turn.id,
      text: prompt,
      revision: 1,
    });
    vi.mocked(reviseChatTask).mockResolvedValue({ ...task, revision: 1 });
    const update = dynamicTool(tools, "update-chat-task");
    const revised = await update.execute(
      { taskId: task.id, prompt, acknowledgement },
      context
    );
    expect(revised).toMatchObject({ status: "running", acknowledgement });
    if (!(update.endsTurn instanceof Function))
      throw new Error("Missing worker update completion policy.");
    expect(await update.endsTurn(revised)).toBe(true);
    expect(await update.endsTurn({ status: "not_running" })).toBe(false);
    expect(reviseChatTask).toHaveBeenCalledWith(
      expect.anything(),
      context.session.id,
      task.id,
      1,
      null
    );
    expect(createChatTask).not.toHaveBeenCalled();
    expect(context.to).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      taskId: task.id,
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(prompt),
      expect.objectContaining({
        idempotencyKey: `${task.id}:1`,
        turnPolicy: "steer",
      })
    );
    expect(send.mock.calls[0]?.[1]?.auth?.attributes).toMatchObject({
      comparisonScope: "inherit",
      calculationOnly: "false",
    });
  });

  it.each([
    ["none", "none"],
    [compared, JSON.stringify(compared)],
  ] as const)(
    "sends the explicitly revised scope only to the revised task",
    async (comparisonScope, expected) => {
      vi.mocked(reviseChatTask).mockResolvedValue({ ...task, revision: 1 });
      await dynamicTool(tools, "update-chat-task").execute(
        { taskId: task.id, prompt: "use the new scope", comparisonScope },
        context
      );
      expect(send.mock.calls[0]?.[1]?.auth?.attributes).toMatchObject({
        chatTaskId: task.id,
        chatTaskRevision: "1",
        comparisonScope: expected,
      });
    }
  );
});

describe("read-chat-task", () => {
  async function researchTools() {
    const current = context.session.auth.current;
    if (!current) throw new Error("Missing fixture auth");
    return evaluateDynamic(
      chatTasks,
      dynamicContextFor({
        auth: {
          current: {
            ...current,
            attributes: {
              ...current.attributes,
              webChatResearchSession: context.session.id,
            },
          },
          initiator: null,
        },
      })
    );
  }
  async function readTool() {
    return dynamicTool(await researchTools(), "read-chat-task");
  }
  it("defers grouped handoffs while keeping single handoff and active steering direct", async () => {
    expect(start.deferred).not.toBe(true);
    expect(start.endsTurn).toBeTypeOf("function");
    expect(immediate.deferred).toBe(true);
    expect(immediate.endsTurn).toBeTypeOf("function");
    expect(group.deferred).toBe(true);
    expect(group.endsTurn).toBeTypeOf("function");
    for (const name of ["update-chat-task", "cancel-chat-task"]) {
      expect(dynamicTool(tools, name).deferred).toBe(true);
    }
    const active = await researchTools();
    for (const name of [
      "update-chat-task",
      "cancel-chat-task",
      "read-chat-task",
    ])
      expect(dynamicTool(active, name).deferred).not.toBe(true);
  });
  it("keeps task status and detail discoverable in a fresh conversation", () => {
    expect(dynamicTool(tools, "read-chat-task").deferred).toBe(true);
    expect(dynamicTool(tools, "list-chat-tasks").deferred).toBe(true);
  });
  it("reads current status and both middle and end evidence in one call", async () => {
    const read = await readTool();
    const answer =
      "x".repeat(1_700) +
      "FY26 -9.4%" +
      "y".repeat(6_000) +
      "https://example.com/filing";
    const result = {
      taskId: task.id,
      originMessageId: task.originMessageId,
      title: task.title,
      followUp: null,
      status: "completed" as const,
      finishedAt: new Date(),
      result: answer,
      chartId: "00000000-0000-4000-8000-000000000012",
    };
    vi.mocked(getChatTaskContext)
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce(undefined);
    expect(await read.execute({ taskId: task.id }, context)).toMatchObject({
      status: "completed",
      result: answer,
      chartId: result.chartId,
      nextOffset: null,
    });
    expect(await read.execute({ taskId: task.id }, context)).toEqual({
      status: "not_found",
    });
    expect(getChatTaskContext).toHaveBeenCalledWith(
      {
        userId: task.createdByUserId,
        workspaceId: task.workspaceId,
      },
      context.session.id,
      task.id
    );
  });
  it("can continue older saved results beyond the current delivery limit", async () => {
    const read = await readTool();
    const answer = "x".repeat(20_000) + "more";
    const result = {
      taskId: task.id,
      originMessageId: task.originMessageId,
      title: task.title,
      followUp: null,
      status: "completed" as const,
      finishedAt: new Date(),
      result: answer,
      chartId: null,
    };
    vi.mocked(getChatTaskContext).mockResolvedValue(result);
    expect(await read.execute({ taskId: task.id }, context)).toMatchObject({
      result: answer.slice(0, 20_000),
      nextOffset: 20_000,
    });
    expect(
      await read.execute({ taskId: task.id, offset: 20_000 }, context)
    ).toMatchObject({ result: "more", nextOffset: null });
  });
});

describe("private Telegram research admission", () => {
  const scope = accessScopeForUser("telegram:123");
  const caller = {
    principalType: "user" as const,
    principalId: scope.userId,
    authenticator: "telegram-pilot",
    issuer: "telegram",
    attributes: {
      workspaceId: scope.workspaceId,
      conversationChannel: "telegram",
      telegramInviteUserId: "123",
    },
  };
  const auth = { current: caller, initiator: caller };
  const channel = { kind: "channel:telegram" as const, metadata: {} };
  const execution = {
    ...toolContextFor({ auth, channel, sessionId: "private-session" }),
    to: vi.fn<EveTools.ToolContext["to"]>(() => ({ send })),
  };
  const telegramOrigin = {
    chatId: "123",
    topicId: 0,
    messageId: 17,
    conversationStart: null,
    sessionId: "private-session",
  };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createChatTask).mockResolvedValue({
      ...task,
      workspaceId: scope.workspaceId,
      createdByUserId: scope.userId,
    });
    getOrigin.mockReturnValue({
      turnId: execution.session.turn.id,
      messageId: "user-post",
      text: "Check the announcement",
      telegram: telegramOrigin,
    });
  });
  it("admits the worker while the Telegram acknowledgement is still in flight", async () => {
    const held = Promise.withResolvers<"delivered">();
    const admitted = Promise.withResolvers<undefined>();
    vi.mocked(deliverTelegramTaskAcknowledgement).mockReturnValueOnce(
      held.promise
    );
    vi.mocked(getPendingTelegramTaskDispatch).mockResolvedValueOnce({
      scope,
      taskId: task.id,
      revision: task.revision,
      chatSessionId: execution.session.id,
      registeredAt: new Date(),
      dispatch: { prompt: "Original assignment", calculationOnly: false },
    });
    send.mockImplementationOnce(async () => {
      admitted.resolve(undefined);
      return {
        sessionId: "worker-session",
        deliveryId: "worker-delivery",
        result: vi.fn<Delivery["result"]>(),
        stream: vi.fn<Delivery["stream"]>(),
      };
    });
    vi.mocked(isTelegramTaskWorkerActive).mockResolvedValue(true);
    const surface = await evaluateDynamic(
      chatTasks,
      dynamicContextFor({ auth, channel })
    );
    const startTelegram = dynamicTool(surface, "start-chat-task");
    const response = startTelegram.execute(
      { acknowledgement: "확인할게요." },
      execution
    );
    try {
      await admitted.promise;
      expect(send.mock.calls[0]?.[1].idempotencyKey).toBe(
        task.id + ":" + String(task.revision)
      );
    } finally {
      held.resolve("delivered");
    }
    await expect(response).resolves.toEqual({ status: "acknowledged" });
  });

  it.each([
    ["pending", "ack_pending", true],
    ["suppressed", "ack_suppressed", true],
    ["uncertain", "ack_uncertain", true],
  ] as const)(
    "retains the registered worker delivery for a %s acknowledgement",
    async (delivery, status, terminal) => {
      vi.mocked(deliverTelegramTaskAcknowledgement).mockResolvedValue(delivery);
      vi.mocked(getPendingTelegramTaskDispatch).mockResolvedValue(null);
      const surface = await evaluateDynamic(
        chatTasks,
        dynamicContextFor({ auth, channel })
      );
      expect(Object.keys(surface ?? {}).toSorted()).toEqual([
        "cancel-chat-task",
        "list-chat-tasks",
        "read-chat-task",
        "send-immediate-answer",
        "start-chat-task",
        "start-chat-tasks",
        "update-chat-task",
      ]);
      for (const name of Object.keys(surface ?? {})) {
        const registered = dynamicTool(surface, name);
        const web = dynamicTool(tools, name);
        expect(registered.inputSchema).toBe(web.inputSchema);
        expect(registered.description).toBe(web.description);
        expect(registered.deferred).toBe(web.deferred);
      }
      const startTelegram = dynamicTool(surface, "start-chat-task");
      const receipt = await startTelegram.execute(
        { acknowledgement: "공시 원문을 확인할게요." },
        execution
      );
      expect(receipt).toEqual({ status });
      if (!(startTelegram.endsTurn instanceof Function))
        throw new Error("Missing terminal status predicate.");
      expect(startTelegram.endsTurn(receipt)).toBe(terminal);
      expect(getPendingTelegramTaskDispatch).toHaveBeenCalledExactlyOnceWith(
        task.id,
        task.revision
      );
      expect(execution.to).not.toHaveBeenCalled();
      expect(createChatTask).toHaveBeenCalledExactlyOnceWith(
        scope,
        expect.objectContaining({
          originMessageId: "user-post",
          chatSessionId: "private-session",
        }),
        expect.objectContaining({
          acknowledgement: "공시 원문을 확인할게요.",
          messageId: 17,
          chatId: "123",
        })
      );
    }
  );
  it.each([
    { status: 503, age: 1000, failed: false },
    { status: 503, age: 6 * 60_000, failed: true },
    { status: 403, age: 1000, failed: true },
  ])(
    "bounds worker admission retries from registration (HTTP $status, age $age)",
    async ({ status, age, failed }) => {
      vi.mocked(getPendingTelegramTaskDispatch).mockResolvedValue({
        scope,
        taskId: task.id,
        revision: 1,
        chatSessionId: execution.session.id,
        registeredAt: new Date(Date.now() - age),
        dispatch: { prompt: "Stored assignment.", calculationOnly: false },
      });
      send.mockRejectedValueOnce(
        Object.assign(new Error("Admission failed"), { status })
      );
      vi.mocked(deliverTelegramTaskResult).mockResolvedValue("pending");
      await expect(
        admitTelegramResearchTask(execution.to, scope, task.id, 1)
      ).rejects.toThrow("Admission failed");
      expect(send.mock.calls.at(-1)?.[1].idempotencyKey).toBe(task.id + ":1");
      expect(vi.mocked(failChatTaskDispatch).mock.calls).toEqual(
        failed ? [[task.id, 1]] : []
      );
      expect(vi.mocked(deliverTelegramTaskResult).mock.calls).toEqual(
        failed ? [[scope, task.id, 1]] : []
      );
    }
  );

  it("rejects an origin from another user before writing or sending", async () => {
    getOrigin.mockReturnValue({
      turnId: execution.session.turn.id,
      messageId: "user-post",
      text: "research",
      telegram: { ...telegramOrigin, chatId: "456" },
    });
    const startTelegram = dynamicTool(
      await evaluateDynamic(chatTasks, dynamicContextFor({ auth, channel })),
      "start-chat-task"
    );
    await expect(
      startTelegram.execute({ acknowledgement: "확인할게요." }, execution)
    ).rejects.toThrow("authenticated originating private message");
    expect(createChatTask).not.toHaveBeenCalled();
    expect(deliverTelegramTaskAcknowledgement).not.toHaveBeenCalled();
  });
});
