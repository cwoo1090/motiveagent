import type * as Eve from "eve";
import { viewOf } from "@tests/helpers/session-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  dynamicContextFor,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import type { isScheduledAgentRunLeaseActive } from "@db/services/scheduled-agent-run-leases";
import type { isTelegramTaskWorkerActive } from "@db/services/telegram-task-delivery";
import type { getGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import type * as Environment from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";

const services = vi.hoisted(() => ({
  getModel: vi.fn<typeof getGatewayModel>(),
  isTaskActive: vi.fn<typeof isTelegramTaskWorkerActive>(),
  isActive: vi.fn<typeof isScheduledAgentRunLeaseActive>(),
}));

vi.mock("eve", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof Eve>())
);
vi.mock("@db/services/scheduled-agent-run-leases", () => ({
  isScheduledAgentRunLeaseActive: services.isActive,
}));
vi.mock("@db/services/telegram-task-delivery", () => ({
  isTelegramTaskWorkerActive: services.isTaskActive,
}));
vi.mock("@db/services/settings", () => ({
  getGatewayModel: services.getModel,
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const environment = await importOriginal<typeof Environment>();
  return {
    ...environment,
    env: { ...environment.env, OPENROUTER_API_KEY: "test-openrouter-key" },
  };
});

import agent from "@agent/agent";

const runId = "00000000-0000-4000-8000-000000000001";
const oldLeaseToken = "00000000-0000-4000-8000-000000000002";
const retryLeaseToken = "00000000-0000-4000-8000-000000000003";

beforeEach(() => {
  vi.clearAllMocks();
  services.getModel.mockResolvedValue("openai/gpt-5.6-sol-fast");
});
afterEach(() => vi.unstubAllGlobals());

describe("root agent model resolution", () => {
  it("accepts a valid retry lease forwarded into an older Eve session", async () => {
    services.isActive.mockImplementation(async (_runId, leaseToken) => {
      return leaseToken === retryLeaseToken;
    });

    const model = await resolveModel();

    expect(services.isActive).toHaveBeenCalledExactlyOnceWith(
      runId,
      retryLeaseToken
    );
    expect(services.getModel).toHaveBeenCalledExactlyOnceWith({
      userId: "user-1",
      workspaceId: "workspace-1",
    });
    expect(model).toBe("openai/gpt-5.6-sol-fast");
  });

  it("rejects a scheduled worker after its lease is replaced", async () => {
    services.isActive.mockResolvedValue(false);

    await expect(resolveModel()).rejects.toThrow(
      "The scheduled run lease is no longer active."
    );
    expect(services.getModel).not.toHaveBeenCalled();
  });

  it("uses the workspace model in Telegram", async () => {
    const scope = accessScopeForUser("telegram:123");
    const principal = {
      attributes: {
        workspaceId: scope.workspaceId,
        conversationChannel: "telegram",
        telegramInviteUserId: "123",
      },
      authenticator: "telegram-pilot",
      principalId: scope.userId,
      principalType: "user" as const,
    };
    const model = await evaluateDynamic(
      agent.model,
      dynamicContextFor({
        auth: { initiator: principal, current: principal },
        channel: { kind: "channel:telegram", metadata: {} },
      })
    );
    expect(services.getModel).toHaveBeenCalledExactlyOnceWith(scope);
    expect(model).toBe("openai/gpt-5.6-sol-fast");
  });

  it("checks the private task worker registration and filters the worker tool list", async () => {
    const owner = accessScopeForUser("telegram:789");
    const principal = {
      issuer: "open-instinct",
      authenticator: "chat-task-worker",
      principalId: owner.userId,
      principalType: "user" as const,
      attributes: {
        workspaceId: owner.workspaceId,
        conversationChannel: "telegram",
        chatTaskId: runId,
        chatTaskRevision: "2",
      },
    };
    const ctx = dynamicContextFor({
      sessionId: "worker-session",
      channel: { kind: "channel:chat-task", metadata: {} },
      auth: { current: principal, initiator: principal },
    });
    services.isTaskActive.mockResolvedValue(false);
    await expect(evaluateDynamic(agent.model, ctx)).rejects.toThrow(
      "no longer active"
    );
    services.isTaskActive.mockResolvedValue(true);
    services.getModel.mockResolvedValue(openRouterHydrogen.id);
    const selected = await evaluateDynamic(agent.model, ctx);
    expect(services.isTaskActive).toHaveBeenCalledWith(
      owner,
      runId,
      2,
      "worker-session"
    );
    expect(services.getModel).toHaveBeenCalledWith(owner);
    if (!(selected instanceof Object) || !("model" in selected))
      throw new Error("Expected a private research model.");
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [toolCall("finish-chat-task")],
            },
            finish_reason: "tool_calls",
          },
        ],
      })
    );
    vi.stubGlobal("fetch", request);
    const names = [
      "read_filing",
      "import_public_table",
      "summarize_table",
      "list_analysis_snapshots",
      "run_python",
      "finish-chat-task",
      "run_browser",
      "send_message",
      "notes__save",
    ];
    await selected.model.doGenerate({
      prompt: [],
      tools: names.map((name) => ({
        type: "function",
        name,
        inputSchema: { type: "object", properties: {} },
      })),
    });
    await expect(
      new Response(request.mock.calls[0]?.[1]?.body).json()
    ).resolves.toMatchObject({
      tools: names.slice(0, 6).map((name) => ({ function: { name } })),
    });
  });

  it.each([
    {
      authenticator: "better-auth",
      channel: "channel:eve",
      effort: "low",
      comparison: false,
      calculation: false,
      revised: false,
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "medium",
      comparison: false,
      calculation: false,
      revised: false,
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "low",
      comparison: true,
      calculation: false,
      revised: false,
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "medium",
      comparison: true,
      calculation: false,
      revised: true,
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "low",
      calculation: true,
      comparison: false,
      revised: false,
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "medium",
      calculation: true,
      comparison: false,
      revised: false,
      failureTurn: "turn-1",
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "low",
      calculation: true,
      comparison: false,
      revised: false,
      failureTurn: "previous-turn",
    },
    {
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "low",
      calculation: true,
      comparison: true,
      revised: false,
      failureTurn: "turn-1",
    },
    {
      // The initiating task was numerical; the new general revision wins.
      authenticator: "chat-task-worker",
      channel: "channel:chat-task",
      effort: "medium",
      calculation: true,
      comparison: false,
      revised: true,
    },
    {
      authenticator: "linq-message",
      channel: "channel:linq",
      effort: undefined,
      comparison: false,
      calculation: false,
      revised: false,
    },
    {
      authenticator: "scheduled-worker",
      channel: "channel:scheduled-run",
      effort: undefined,
      comparison: false,
      calculation: false,
      revised: false,
    },
  ] as const)(
    "serializes routing and reasoning for $authenticator (comparison=$comparison, calculation=$calculation, revised=$revised)",
    async (scenario) => {
      const {
        authenticator,
        channel,
        effort,
        comparison,
        calculation,
        revised,
      } = scenario;
      const turnId =
        "failureTurn" in scenario ? scenario.failureTurn : undefined;
      const failedCallRunId = "failed-verification";
      const view = turnId
        ? viewOf([
            [
              {
                type: "model.requested",
                data: { runId: failedCallRunId, owner: { turnId } },
              },
              {
                type: "call.requested",
                scope: { runId: failedCallRunId, turnId },
                data: {
                  callId: "calc",
                  owner: { runId: failedCallRunId },
                  capability: { kind: "tool", name: "run_python" },
                  input: {},
                },
              },
              {
                type: "call.settled",
                scope: { runId: failedCallRunId, turnId },
                data: {
                  callId: "calc",
                  outcome: "completed",
                  output: {
                    status: "error",
                    message: "An evidence ref was unavailable.",
                  },
                },
              },
            ],
          ])
        : undefined;
      services.getModel.mockResolvedValue(openRouterHydrogen.id);
      const request = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          choices: [
            {
              message: { role: "assistant", content: "done" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: 12,
            cost: 0.001,
          },
        })
      );
      vi.stubGlobal("fetch", request);
      const model = await evaluateDynamic(
        agent.model,
        dynamicContextFor({
          view,
          channel: { kind: channel, metadata: {} },
          auth: {
            current: revised
              ? {
                  attributes: {
                    workspaceId: "workspace-1",
                    chatTaskRevision: "1",
                  },
                  authenticator,
                  principalId: "user-1",
                  principalType: "user",
                }
              : null,
            initiator: {
              attributes: {
                workspaceId: "workspace-1",
                ...(comparison && { sourceComparison: "true" }),
                ...(calculation && { calculationOnly: "true" }),
              },
              authenticator,
              principalId: "user-1",
              principalType: "user",
            },
          },
        })
      );

      if (!(model instanceof Object) || !("model" in model)) {
        throw new Error("Expected an OpenRouter model selection.");
      }
      const result = await model.model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      });
      expect(request).toHaveBeenCalledTimes(1);
      const [url, options] = request.mock.calls[0] ?? [];
      expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
      const payload = z
        .record(z.string(), z.unknown())
        .parse(await new Response(options?.body).json());
      expect(payload.model).toBe(openRouterHydrogen.modelId);
      expect(payload.provider).toEqual(
        effort ? { sort: "latency", allow_fallbacks: true } : undefined
      );
      expect(payload.reasoning).toEqual(effort ? { effort } : undefined);
      expect(result.providerMetadata?.gateway?.cost).toBe(0.001);
    }
  );
});

function toolCall(name: string) {
  return {
    id: "call-1",
    type: "function",
    function: { name, arguments: "{}" },
  };
}

async function resolveModel() {
  return evaluateDynamic(agent.model, scheduledWorkerContext());
}

function scheduledWorkerContext() {
  return dynamicContextFor({
    auth: {
      current: {
        attributes: {
          scheduledRunId: runId,
          scheduledRunLeaseToken: retryLeaseToken,
          workspaceId: "workspace-1",
        },
        authenticator: "scheduled-worker",
        principalId: "user-1",
        principalType: "user",
      },
      initiator: {
        attributes: {
          scheduledRunId: runId,
          scheduledRunLeaseToken: oldLeaseToken,
          workspaceId: "workspace-1",
        },
        authenticator: "scheduled-worker",
        principalId: "user-1",
        principalType: "user",
      },
    },
    sessionId: "worker-session",
  });
}
