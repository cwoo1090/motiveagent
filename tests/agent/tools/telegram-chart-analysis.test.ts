import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { JsonObject } from "eve/events";
import type * as EveTools from "eve/tools";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import * as Database from "@db";
import * as schema from "@db/schema";
import { createChatTask, setChatTaskSession } from "@db/services/chat-tasks";
import { claimSession } from "@db/services/sessions";
import { readAnalysisSnapshot } from "@agent/lib/python-analysis/snapshots";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import { ensureScope } from "@db/services/scope";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import { viewOf } from "@tests/helpers/session-view";
import python from "@agent/tools/run_python";
import gmail from "@agent/tools/gmail";
import vault from "@agent/tools/vault";
import create from "@agent/tools/create_price_chart";
import inspect from "@agent/tools/inspect_chart_series";
import annotate from "@agent/tools/annotate_price_chart";
import flow from "@agent/tools/get_investor_flow";
import sector from "@agent/tools/get_sector_performance";

vi.mock(import("@agent/lib/python-analysis/execution"), () => ({
  runPythonAnalysis: vi.fn<typeof runPythonAnalysis>(),
}));
vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock("eve/context", () => ({
  defineState<T>(_name: string, initial: () => T) {
    let current = initial();
    return {
      get: () => current,
      update: (fn: (value: T) => T) => {
        current = fn(current);
      },
    };
  },
}));
vi.mock(import("@shared/environment"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    env: {
      ...actual.env,
      MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
      MARKET_QUOTE_GATEWAY_TOKEN: "fixture",
      MARKET_QUOTE_CLIENT_ID: "fixture",
      MARKET_QUOTE_CLIENT_SECRET: "fixture",
    },
  };
});

const database = new PGlite();
beforeAll(async () => {
  vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://mini.example.test");
  const fixture = drizzle(database, { schema });
  await migrate(fixture, { migrationsFolder: "./db/migrations" });
  // SAFETY: PGlite exercises the same Drizzle membership- and owner-scoped chart queries.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test substitutes a local PostgreSQL driver.
  vi.spyOn(Database, "db", "get").mockReturnValue(fixture as never);
});
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await database.close();
});

function conversation(
  chatId: string,
  sessionId: string,
  turnId: string,
  chartId?: string
) {
  const scope = accessScopeForUser(`telegram:${chatId}`);
  const principal = {
    principalId: scope.userId,
    principalType: "user" as const,
    authenticator: "telegram-pilot",
    attributes: {
      workspaceId: scope.workspaceId,
      conversationChannel: "telegram",
      telegramInviteUserId: chatId,
    },
  };
  const auth = { current: principal, initiator: principal };
  const channel = { kind: "channel:telegram" as const, metadata: {} };
  const callId = "create-call";
  const model = { turnId, runId: "chart-model" };
  const view = chartId
    ? viewOf([
        [
          {
            type: "model.requested",
            data: { runId: model.runId, owner: { turnId } },
          },
          {
            type: "call.requested",
            scope: model,
            data: {
              callId,
              owner: { runId: model.runId },
              capability: { kind: "tool", name: "create_price_chart" },
              input: {},
            },
          },
          {
            type: "call.settled",
            scope: model,
            data: {
              callId,
              outcome: "completed",
              output: { status: "chart_ready", id: chartId },
            },
          },
        ],
      ])
    : undefined;
  const request = dynamicContextFor({ auth, channel, sessionId, view });
  const execution = toolContextFor({ auth, channel, sessionId, callId });
  return {
    scope,
    request: {
      ...request,
      turn: { id: turnId, input: [], status: "running" as const },
    },
    execution: {
      ...execution,
      session: {
        ...execution.session,
        turn: { ...execution.session.turn, id: turnId },
      },
    },
  };
}

async function run(
  definition: EveTools.ToolDefinition,
  input: JsonObject,
  execution: EveTools.ToolContext
) {
  if (!(definition.inputSchema instanceof z.ZodType))
    throw new Error("Expected a typed chart input.");
  return definition.execute(definition.inputSchema.parse(input), execution);
}

it("creates, inspects and annotates an invited user's chart in the issuing Telegram turn only", async () => {
  const alice = conversation("123", "private-a", "turn-a");
  const bob = conversation("456", "private-a", "turn-a");
  await ensureScope(alice.scope);
  await ensureScope(bob.scope);
  const candles = [2, 3, 4, 5, 6].map((day) => ({
    timestamp: new Date(Date.UTC(2026, 0, day)).toISOString(),
    openPrice: "100",
    highPrice: "104",
    lowPrice: "99",
    closePrice: "103",
    currency: "KRW",
    volume: "1000",
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () =>
      Response.json({ result: { candles, nextBefore: null } })
    )
  );
  expect(await evaluateDynamic(flow, alice.request)).toHaveProperty(
    "inputSchema"
  );
  expect(await evaluateDynamic(sector, alice.request)).toHaveProperty(
    "inputSchema"
  );
  const createTool = dynamicTool(
    await evaluateDynamic(create, alice.request),
    "create_price_chart"
  );
  const ready = z.object({ status: z.literal("chart_ready"), id: z.uuid() });
  const original = ready.parse(
    await run(
      createTool,
      {
        query: "삼성전자",
        interval: "1d",
        period: { kind: "latest", count: 5 },
      },
      alice.execution
    )
  );
  const issued = conversation("123", "private-a", "turn-a", original.id);
  const inspectTool = dynamicTool(
    await evaluateDynamic(inspect, issued.request),
    "inspect_chart_series"
  );
  const annotateTool = dynamicTool(
    await evaluateDynamic(annotate, issued.request),
    "annotate_price_chart"
  );
  const inspection = { chartId: original.id, limit: 1 };
  const annotation = {
    chartId: original.id,
    marks: [
      {
        kind: "point",
        label: "저점",
        anchors: [{ at: "2026-01-05", field: "low" }],
      },
    ],
  };
  await expect(
    run(inspectTool, inspection, issued.execution)
  ).resolves.toMatchObject({ status: "available" });
  const marked = ready.parse(
    await run(annotateTool, annotation, issued.execution)
  );
  expect(marked.id).not.toBe(original.id);
  const saved = await readWorkspacePriceChart(alice.scope, marked.id);
  expect(saved?.annotations).toHaveLength(1);
  expect(await readWorkspacePriceChart(bob.scope, marked.id)).toBeNull();

  await Promise.all(
    [
      conversation("456", "private-a", "turn-a", original.id),
      conversation("123", "private-b", "turn-a", original.id),
      conversation("123", "private-a", "turn-b", original.id),
    ].map(async (denied) => {
      await expect(
        evaluateDynamic(inspect, denied.request)
      ).resolves.toBeNull();
      await expect(
        evaluateDynamic(annotate, denied.request)
      ).resolves.toBeNull();
      await expect(
        run(inspectTool, inspection, denied.execution)
      ).resolves.toMatchObject({ status: "chart_unavailable" });
      await expect(
        run(annotateTool, annotation, denied.execution)
      ).resolves.toMatchObject({ status: "chart_unavailable" });
    })
  );
});

it("lets a Telegram-origin worker use public market tools and isolated computation with its bound task identity", async () => {
  const owner = accessScopeForUser("telegram:901");
  const chatSessionId = "telegram-research-origin";
  const sessionId = "telegram-research-worker";
  await ensureScope(owner);
  await claimSession(owner, chatSessionId);
  const task = await createChatTask(owner, {
    chatSessionId,
    originMessageId: "original:user",
    originText: "원자료를 비교해 줘",
    title: "원자료 비교",
    revision: 1,
  });
  await setChatTaskSession(task.id, sessionId);
  const principal = {
    authenticator: "chat-task-worker",
    issuer: "open-instinct",
    principalType: "user" as const,
    principalId: owner.userId,
    attributes: {
      workspaceId: owner.workspaceId,
      conversationChannel: "telegram",
      chatTaskId: task.id,
      chatTaskRevision: "1",
    },
  };
  const auth = { current: principal, initiator: principal };
  const channel = { kind: "channel:chat-task" as const, metadata: {} };
  const request = dynamicContextFor({ auth, channel, sessionId });
  const execution = toolContextFor({
    auth,
    channel,
    sessionId,
    callId: "owned-analysis",
  });

  expect(await evaluateDynamic(flow, request)).toHaveProperty("inputSchema");
  expect(await evaluateDynamic(sector, request)).toHaveProperty("inputSchema");
  expect(
    dynamicTool(await evaluateDynamic(create, request), "create_price_chart")
  ).toBeDefined();
  expect(await evaluateDynamic(vault, request)).toBeNull();
  expect(await evaluateDynamic(gmail, request)).toBeNull();
  const compute = dynamicTool(
    await evaluateDynamic(python, request),
    "run_python"
  );
  vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
    status: "ok",
    result: 12,
  });
  const { snapshot_id } = z
    .object({ status: z.literal("ok"), snapshot_id: z.uuid() })
    .parse(await run(compute, { code: "emit(6+6)" }, execution));
  expect(await readAnalysisSnapshot(execution, snapshot_id)).toMatchObject({
    code: "emit(6+6)",
  });
  const foreign = accessScopeForUser("telegram:902");
  const stranger = {
    ...principal,
    principalId: foreign.userId,
    attributes: { ...principal.attributes, workspaceId: foreign.workspaceId },
  };
  const foreignWorker = toolContextFor({
    sessionId,
    channel,
    auth: { current: stranger, initiator: stranger },
  });
  expect(await readAnalysisSnapshot(foreignWorker, snapshot_id)).toBeNull();
});
