import { accessScopeForUser } from "@shared/identity/access-scope";
import type * as EveTools from "eve/tools";
import type { JsonObject } from "eve/events";
import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);
import type {
  CreateScheduledAgentJob,
  createScheduledAgentJob,
  getScheduledAgentRunInput,
  getScheduledAgentRunInputForReport,
  listScheduledAgentJobs,
  updateScheduledAgentJob,
} from "@db/services/scheduled-agent-jobs";
import type { listMarketWatches } from "@db/services/market-watches";

const services = vi.hoisted(() => ({
  create: vi.fn<typeof createScheduledAgentJob>(),
  getInput: vi.fn<typeof getScheduledAgentRunInput>(),
  getInputForReport: vi.fn<typeof getScheduledAgentRunInputForReport>(),
  list: vi.fn<typeof listScheduledAgentJobs>(),
  update: vi.fn<typeof updateScheduledAgentJob>(),
  markets: vi.fn<typeof listMarketWatches>(),
}));

vi.mock("@db/services/scheduled-agent-jobs", () => ({
  createScheduledAgentJob: services.create,
  getScheduledAgentRunInput: services.getInput,
  getScheduledAgentRunInputForReport: services.getInputForReport,
  listScheduledAgentJobs: services.list,
  updateScheduledAgentJob: services.update,
}));

vi.mock("@db/services/market-watches", () => ({
  listMarketWatches: services.markets,
}));

import messaging from "@agent/tools/messaging";
import schedules from "@agent/tools/schedules";

describe("schedule tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    services.markets.mockResolvedValue([]);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 202 }))
    );
  });

  it("lets interactive and reporting turns resume scheduled input", async () => {
    const workerToolsByContext = await Promise.all([
      evaluateDynamic(schedules, dynamicContext("scheduled-worker")),
      evaluateDynamic(schedules, resumedWorkerContext()),
    ]);
    for (const workerTools of workerToolsByContext) {
      expect(Object.keys(workerTools ?? {})).toEqual(["no_reply"]);
      expect(dynamicTool(workerTools, "no_reply").endsTurn).toBe(true);
    }
    expect(
      await evaluateDynamic(schedules, dynamicContext("scheduled-result"))
    ).not.toBeNull();
    const interactiveTools = await evaluateDynamic(
      schedules,
      dynamicContext("linq")
    );
    const answer = dynamicTool(interactiveTools, "schedules-answer");
    services.getInput.mockResolvedValue({
      leaseToken: "00000000-0000-4000-8000-000000000003",
      runId: "00000000-0000-4000-8000-000000000002",
    });
    await answer.execute(
      {
        answer: "DCA",
        runId: "00000000-0000-4000-8000-000000000002",
      },
      toolContext("schedules-answer", "linq")
    );
    expect(services.getInput).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      {
        conversationChannel: "linq",
        conversationId: "linq:dm:chat-1",
      },
      "00000000-0000-4000-8000-000000000002"
    );

    expect(fetch).toHaveBeenCalledWith(
      new URL("https://example.com/internal/scheduled-run/respond"),
      expect.objectContaining({ method: "POST" })
    );

    services.getInputForReport.mockResolvedValue({
      leaseToken: "00000000-0000-4000-8000-000000000003",
      runId: "00000000-0000-4000-8000-000000000002",
    });
    const reportTools = await evaluateDynamic(
      schedules,
      dynamicContext("scheduled-result")
    );
    const reportAnswer = dynamicTool(reportTools, "schedules-answer");
    await reportAnswer.execute(
      {
        answer: "LGA",
        runId: "00000000-0000-4000-8000-000000000002",
      },
      scheduledReportToolContext()
    );
    expect(services.getInputForReport).toHaveBeenCalledExactlyOnceWith(
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000004"
    );

    await expect(
      reportAnswer.execute(
        {
          answer: "LGA",
          runId: "00000000-0000-4000-8000-000000000002",
        },
        toolContext("schedules-answer", "scheduled-result")
      )
    ).rejects.toThrow("This reporting turn cannot resume that run.");
    expect(services.getInput).toHaveBeenCalledOnce();
  });

  it("does not report a scheduled answer as resumed when the callback hits an HTML fallback", async () => {
    services.getInput.mockResolvedValue({
      leaseToken: "00000000-0000-4000-8000-000000000003",
      runId: "00000000-0000-4000-8000-000000000002",
    });
    vi.mocked(fetch).mockResolvedValue(
      new Response("<h1>404</h1>", { status: 200 })
    );
    const tools = await evaluateDynamic(schedules, dynamicContext("linq"));
    await expect(
      dynamicTool(tools, "schedules-answer").execute(
        { answer: "Beta", runId: "00000000-0000-4000-8000-000000000002" },
        toolContext("schedules-answer", "linq")
      )
    ).rejects.toThrow("The scheduled task could not be resumed.");
  });

  it("registers a timed schedule through watches_create", async () => {
    const job = scheduledJob();
    services.create.mockResolvedValue(job);

    const context = toolContext("watches_create");
    const result = await executeWatch(
      "watches_create",
      context,
      timedWatchInput({
        missedRunPolicy: "run_latest",
        prompt: "Send the morning summary.",
        timing: {
          frequency: "daily",
          kind: "calendar",
          localTime: "09:00",
          timezone: "America/New_York",
        },
      })
    );

    expect(services.create).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      {
        conversationChannel: "linq",
        conversationId: "linq:dm:chat-1",
        missedRunPolicy: "run_latest",
        prompt: "Send the morning summary.",
        replyAnchorMessageId: "message-1",
        timing: {
          frequency: "daily",
          kind: "calendar",
          localTime: "09:00",
          timezone: "America/New_York",
        },
      }
    );
    expect(result).toEqual(scheduleSummary(job));
  });

  it("lists timed schedules on Linq without querying unavailable market watches", async () => {
    const job = scheduledJob();
    services.list.mockResolvedValue([job]);

    const result = await executeWatch(
      "watches_list",
      toolContext("watches_list"),
      {}
    );

    expect(services.markets).not.toHaveBeenCalled();
    expect(services.list).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      {
        conversationChannel: "linq",
        conversationId: "linq:dm:chat-1",
      }
    );
    expect(result).toEqual([scheduleListSummary(job)]);
  });

  it("routes a tagged schedule ID to its scoped timed update", async () => {
    const job = scheduledJob();
    services.update.mockResolvedValue(job);

    const result = await executeWatch(
      "watches_update",
      toolContext("watches_update"),
      {
        id: `schedule:${job.id}`,
        status: "paused",
      }
    );

    expect(services.update).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      {
        conversationChannel: "linq",
        conversationId: "linq:dm:chat-1",
      },
      job.id,
      expect.objectContaining({ status: "paused" })
    );
    expect(result).toEqual(scheduleSummary(job));
  });

  it("rejects a condition edit on a timed ID and cancels that item by its tagged ID", async () => {
    const job = scheduledJob();
    const context = toolContext("watches_update");
    const id = `schedule:${job.id}`;
    await expect(
      executeWatch("watches_update", context, {
        id,
        rule: JSON.stringify({
          kind: "sec_filing",
          symbol: "NVDA",
          forms: ["8-K"],
        }),
      })
    ).rejects.toThrow("Use a schedule rule to edit a timed schedule.");
    expect(services.update).not.toHaveBeenCalled();
    services.update.mockResolvedValue({
      ...job,
      status: "deleted",
      nextRunAt: null,
    });
    await expect(
      executeWatch("watches_update", context, { id, status: "cancelled" })
    ).resolves.toMatchObject({
      id,
      kind: "schedule",
      status: "cancelled",
      nextAt: null,
    });
    expect(services.update).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      { conversationChannel: "linq", conversationId: "linq:dm:chat-1" },
      job.id,
      expect.objectContaining({ status: "deleted" })
    );
  });

  it("omits messaging capabilities outside their valid turns", async () => {
    expect(
      await evaluateDynamic(messaging, dynamicContext("scheduled-worker"))
    ).toBeNull();
    expect(await evaluateDynamic(messaging, resumedWorkerContext())).toBeNull();
    const reportMessaging = await evaluateDynamic(
      messaging,
      dynamicContext("scheduled-result", "channel:linq")
    );
    expect(Object.keys(reportMessaging ?? {})).toEqual(["send_message"]);

    const debugMessaging = await evaluateDynamic(
      messaging,
      dynamicContext("test", "channel:eve")
    );
    const interactiveMessaging = await evaluateDynamic(
      messaging,
      dynamicContext("test", "channel:linq")
    );
    expect(Object.keys(debugMessaging ?? {}).toSorted()).toEqual([
      "react_to_message",
      "send_message",
      "share_contact",
    ]);
    expect(Object.keys(interactiveMessaging ?? {}).toSorted()).toEqual([
      "react_to_message",
      "send_message",
      "share_contact",
    ]);
    const reportSend = dynamicTool(reportMessaging, "send_message");
    const interactiveSend = dynamicTool(interactiveMessaging, "send_message");
    const debugSend = dynamicTool(debugMessaging, "send_message");
    if (
      !(reportSend.inputSchema instanceof z.ZodType) ||
      !(interactiveSend.inputSchema instanceof z.ZodType) ||
      !(debugSend.inputSchema instanceof z.ZodType)
    ) {
      throw new Error("Expected authored send_message schemas.");
    }
    const reply = {
      kind: "message",
      replyTo: { kind: "current" },
      text: "This one.",
    } as const;
    const webReply = { ...reply, followUp: null };
    expect(interactiveSend.inputSchema.safeParse(reply).success).toBe(true);
    expect(interactiveSend.inputSchema.safeParse(webReply).success).toBe(false);
    expect(debugSend.inputSchema.safeParse(reply).success).toBe(true);
    expect(debugSend.inputSchema.safeParse(webReply).success).toBe(true);
    expect(reportSend.inputSchema.safeParse(reply).success).toBe(true);
    expect(z.toJSONSchema(debugSend.inputSchema)).toMatchObject({
      type: "object",
      properties: { replyTo: { type: "object" } },
    });
    expect(
      debugSend.execute(webReply, toolContext("send_message", "test", "eve"))
    ).toEqual({ ...reply, purpose: "final" });
    expect(
      debugSend.execute(
        { ...webReply, purpose: "progress" },
        toolContext("send_message", "test", "eve")
      )
    ).toEqual({ ...reply, purpose: "progress" });
    expect(() =>
      debugSend.execute(
        {
          kind: "link",
          followUp: null,
          text: "A link preview cannot contain this text.",
          url: "https://example.com",
        },
        toolContext("send_message", "test", "eve")
      )
    ).toThrow(/Unrecognized key/);
  });

  it("delivers the WebChat follow-up once after the complete answer", async () => {
    const tools = await evaluateDynamic(
      messaging,
      dynamicContext("test", "channel:eve")
    );
    const send = dynamicTool(tools, "send_message");
    const ctx = toolContext("send_message", "test", "eve");
    const question = "Which driver should we compare next?";
    const body = { kind: "message", purpose: "final", followUp: question };
    const answers = ["First.", "Second.", "Third.", "Fourth.", "Fifth."];
    const longAnswer = "x".repeat(20_000);
    if (!(send.outputSchema instanceof z.ZodType)) {
      throw new Error("Expected the WebChat delivery output schema.");
    }
    for (const [content, expected] of [
      [{ text: longAnswer }, [longAnswer, question]],
      [{ text: `Answer.\n\n${question}` }, ["Answer.", question]],
      [{ bubbles: answers }, [...answers, question]],
      [{ bubbles: ["Answer.", question] }, ["Answer.", question]],
    ] as const) {
      const output = send.execute({ ...body, ...content }, ctx);
      expect(output).toEqual({
        kind: "message",
        purpose: "final",
        bubbles: expected,
      });
      expect(send.outputSchema.safeParse(output).success).toBe(true);
    }
    expect(() =>
      send.execute({ ...body, purpose: "progress", text: "Looking." }, ctx)
    ).toThrow(/final answer/u);
    expect(() =>
      send.execute(
        { kind: "link", url: "https://example.com", followUp: question },
        ctx
      )
    ).toThrow(/final answer/u);
  });

  it("creates an invited Telegram user's schedule for their own private chat", async () => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123,456");
    try {
      const scope = accessScopeForUser("telegram:123");
      const caller = {
        attributes: {
          conversationChannel: "telegram",
          conversationId: "456",
          telegramTopicId: "72",
          telegramMessageId: "101",
          workspaceId: scope.workspaceId,
        },
        authenticator: "telegram-pilot",
        principalId: scope.userId,
        principalType: "user" as const,
      };
      const auth = { current: caller, initiator: caller };
      const channel = { kind: "channel:telegram" as const, metadata: {} };
      const context = toolContextFor({ auth, channel });
      services.create.mockResolvedValue(scheduledJob());
      const request = {
        prompt: "Check my closing price",
        timing: { kind: "once" as const, at: "2027-03-13T00:00:00.000Z" },
        missedRunPolicy: "run_latest" as const,
      };
      await executeWatch("watches_create", context, timedWatchInput(request));
      expect(services.create).toHaveBeenCalledExactlyOnceWith(scope, {
        ...request,
        conversationChannel: "telegram",
        conversationId: "123",
        telegramTopicId: 72,
        telegramOriginSessionId: "test-session",
        replyAnchorMessageId: "101",
      });
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "456");
      await expect(
        executeWatch("watches_create", context, timedWatchInput(request))
      ).rejects.toThrow(/tool map|invited Telegram user/u);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a redeemed Telegram invitation bound to the numeric account through a username change", async () => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "456");
    try {
      const scope = accessScopeForUser("telegram:123");
      const caller = {
        attributes: {
          conversationChannel: "telegram",
          workspaceId: scope.workspaceId,
          telegramInviteUserId: "123",
          telegramUsername: "invited_username",
        },
        authenticator: "telegram-pilot",
        principalId: scope.userId,
        principalType: "user" as const,
      };
      const channel = { kind: "channel:telegram" as const, metadata: {} };
      const renamed = {
        ...caller,
        attributes: {
          ...caller.attributes,
          telegramUsername: "renamed_account",
        },
      };
      const completedId = "00000000-0000-4000-8000-000000000007";
      services.list.mockResolvedValue([
        scheduledJob(),
        {
          ...scheduledJob(),
          id: completedId,
          status: "completed",
          nextRunAt: null,
        },
      ]);
      const conditionId = "00000000-0000-4000-8000-000000000009";
      services.markets.mockResolvedValue([
        {
          id: conditionId,
          channel: "telegram",
          rule: { kind: "sec_filing", symbol: "NVDA", forms: ["8-K"] },
          mode: "once",
          status: "active",
          validationError: null,
          lastCheckAt: null,
          lastCheck: null,
          nextCheckAt: new Date("2026-09-02T13:01:00Z"),
          latestAlert: null,
        },
      ]);
      const listed = await executeWatch(
        "watches_list",
        toolContextFor({
          auth: { current: renamed, initiator: caller },
          channel,
        }),
        {}
      );
      expect(services.list).toHaveBeenCalledExactlyOnceWith(scope, {
        conversationChannel: "telegram",
        conversationId: "123",
        telegramOriginSessionId: "test-session",
        telegramTopicId: undefined,
      });
      expect(services.markets).toHaveBeenCalledExactlyOnceWith(scope);
      expect(listed).toMatchObject([
        { kind: "schedule", id: `schedule:${scheduledJob().id}` },
        { kind: "condition", id: `condition:${conditionId}` },
        {
          kind: "schedule",
          id: `schedule:${completedId}`,
          status: "completed",
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("owns web schedules by their Eve session", async () => {
    const job = scheduledJob({
      conversationChannel: "eve",
      conversationId: "session-1",
    });
    services.create.mockResolvedValue(job);

    await executeWatch(
      "watches_create",
      toolContext("watches_create", "local-dev", "eve"),
      timedWatchInput({
        missedRunPolicy: "run_latest",
        prompt: "Send the morning summary.",
        timing: {
          frequency: "daily",
          kind: "calendar",
          localTime: "09:00",
          timezone: "America/New_York",
        },
      })
    );

    expect(services.create).toHaveBeenCalledWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      expect.objectContaining({
        conversationChannel: "eve",
        conversationId: "session-1",
      })
    );
  });
});

function dynamicContext(
  authenticator: string,
  kind: DynamicContext["channel"]["kind"] = "channel:scheduled-run"
) {
  return dynamicContextFor({
    auth: {
      current: {
        attributes: {},
        authenticator,
        principalId: "user-1",
        principalType: "user",
      },
      initiator: null,
    },
    channel: { kind, metadata: {} },
    sessionId: "session-1",
  });
}

function resumedWorkerContext() {
  const context = dynamicContext("linq");
  return dynamicContextFor({
    auth: {
      ...context.session.auth,
      initiator: {
        attributes: {},
        authenticator: "scheduled-worker",
        principalId: "user-1",
        principalType: "user",
      },
    },
    channel: context.channel,
    sessionId: context.session.id,
  });
}

function toolContext(
  toolName: string,
  authenticator = "test",
  conversationChannel: "eve" | "linq" = "linq",
  attributes: Record<string, string> = {}
): ToolContext {
  return toolContextFor({
    channel: {
      kind: conversationChannel === "eve" ? "channel:eve" : "channel:linq",
      metadata: {},
    },
    auth: {
      current: {
        attributes: {
          conversationChannel,
          conversationId: "linq:dm:chat-1",
          linqMessageId: "message-1",
          linqThreadId: "linq:dm:chat-1",
          workspaceId: "workspace-1",
          ...attributes,
        },
        authenticator,
        principalId: "user-1",
        principalType: "user",
      },
      initiator: null,
    },
    callId: "call-schedule",
    sessionId: "session-1",
    toolName,
  });
}

function scheduledReportToolContext() {
  return toolContext("schedules-answer", "scheduled-result", "linq", {
    scheduleId: "00000000-0000-4000-8000-000000000001",
    scheduledReportLeaseToken: "00000000-0000-4000-8000-000000000004",
    scheduledReportSequence: "1",
    scheduledRunId: "00000000-0000-4000-8000-000000000002",
  });
}

async function executeWatch(
  name: string,
  context: ToolContext,
  input: JsonObject
) {
  const { default: watches } = await import("@agent/tools/watches");
  const tools = await evaluateDynamic(
    watches,
    dynamicContextFor({
      auth: context.session.auth,
      channel: context.channel,
      sessionId: context.session.id,
    })
  );
  const definition = dynamicTool(tools, name);
  if (!(definition.inputSchema instanceof z.ZodType))
    throw new TypeError("Expected a watch schema.");
  return definition.execute(definition.inputSchema.parse(input), context);
}

function timedWatchInput(
  definition: Pick<
    CreateScheduledAgentJob,
    "prompt" | "timing" | "missedRunPolicy"
  >
) {
  return {
    rule: JSON.stringify({ kind: "schedule", ...definition }),
  };
}

function scheduledJob(
  conversation: {
    conversationChannel: "eve" | "linq";
    conversationId: string;
  } = {
    conversationChannel: "linq",
    conversationId: "linq:dm:chat-1",
  }
): Awaited<ReturnType<typeof listScheduledAgentJobs>>[number] {
  return {
    createdAt: new Date("2026-09-01T12:00:00.000Z"),
    createdByUserId: "user-1",
    id: "00000000-0000-4000-8000-000000000001",
    lastError: null,
    lastRunAt: null,
    latestRun: null,
    ...conversation,
    missedRunPolicy: "run_latest",
    nextRunAt: new Date("2026-09-02T13:00:00.000Z"),
    prompt: "Send the morning summary.",
    replyAnchorMessageId: null,
    telegramTopicId: null,
    telegramOriginSessionId: null,
    revision: 0,
    status: "active",
    timing: {
      frequency: "daily",
      kind: "calendar",
      localTime: "09:00",
      timezone: "America/New_York",
    },
    updatedAt: new Date("2026-09-01T12:00:00.000Z"),
    workspaceId: "workspace-1",
  };
}

function scheduleSummary(job: ReturnType<typeof scheduledJob>) {
  return {
    createdAt: job.createdAt.toISOString(),
    id: `schedule:${job.id}`,
    kind: "schedule",
    channel:
      job.conversationChannel === "eve" ? "web" : job.conversationChannel,
    lastError: job.lastError,
    lastRunAt: job.lastRunAt?.toISOString() ?? null,
    nextAt: job.nextRunAt?.toISOString() ?? null,
    prompt: job.prompt,
    status: job.status,
    timing: job.timing,
  };
}

function scheduleListSummary(job: ReturnType<typeof scheduledJob>) {
  return { ...scheduleSummary(job), latestRun: null };
}
