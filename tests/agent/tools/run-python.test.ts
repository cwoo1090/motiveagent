import { createHash } from "node:crypto";
import { isScheduledAgentRunLeaseActive } from "@db/services/scheduled-agent-run-leases";
import type * as EveTools from "eve/tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readAnalysisSnapshot,
  saveAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { viewOf } from "@tests/helpers/session-view";
import { z } from "zod";
import {
  issueEvidence,
  visibleEvidenceRefs,
} from "@agent/lib/evidence-references";
import * as originals from "@agent/lib/python-analysis/call-outputs";
import { resolveAnalysisDatasets } from "@agent/lib/market-quotes/analysis-data";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock(import("@db/services/scheduled-agent-run-leases"), () => ({
  isScheduledAgentRunLeaseActive:
    vi.fn<typeof isScheduledAgentRunLeaseActive>(),
}));

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock(import("@agent/lib/market-quotes/analysis-data"), () => ({
  resolveAnalysisDatasets: vi.fn<typeof resolveAnalysisDatasets>(),
}));
vi.mock(import("@agent/lib/python-analysis/execution"), () => ({
  runPythonAnalysis: vi.fn<typeof runPythonAnalysis>(),
}));

vi.mock(import("@agent/lib/python-analysis/snapshots"), () => ({
  readAnalysisSnapshot: vi.fn<typeof readAnalysisSnapshot>(),
  saveAnalysisSnapshot: vi.fn<typeof saveAnalysisSnapshot>(),
}));

import dynamicPython from "@agent/tools/run_python";

const worker = {
  principalType: "user" as const,
  principalId: "user-1",
  authenticator: "chat-task-worker",
  attributes: {
    workspaceId: "workspace-1",
    chatTaskId: "task-1",
    chatTaskRevision: "1",
  },
};
const context = dynamicContextFor({
  auth: { current: worker, initiator: worker },
  channel: { kind: "channel:chat-task", metadata: {} },
});
const id = "ds_0123456789abcdef01234567";
const input = {
  dataset_ids: [id],
  code: `import json\nrows = json.load(open("${id}.json"))\nprint(json.dumps(len(rows)))`,
};

async function pythonTool(dynamic = context) {
  const definition = dynamicTool(
    await evaluateDynamic(dynamicPython, dynamic),
    "run_python"
  );
  if (!(definition.inputSchema instanceof z.ZodType))
    throw new Error("Missing Python input schema");
  return { definition, inputSchema: definition.inputSchema };
}

const snapshotId = "01234567-1234-4000-8000-0123456789ab";
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(saveAnalysisSnapshot).mockImplementation(
    async (_context, { result, sources, files }) => ({
      id: snapshotId,
      result,
      sourceUrls: [
        ...sources.map((s) => s.url),
        ...files.flatMap((f) => (f.source ? [f.source.url] : [])),
      ],
    })
  );
});

function telegramUser(chatId: string) {
  const scope = accessScopeForUser(`telegram:${chatId}`);
  return {
    attributes: {
      workspaceId: scope.workspaceId,
      conversationChannel: "telegram",
    },
    principalId: scope.userId,
    authenticator: "telegram-pilot",
    principalType: "user" as const,
  };
}

it("runs invited Telegram calculations against the active private turn and rejects another user's execution", async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "456");
  try {
    const member = telegramUser("123");
    const alice = {
      ...member,
      attributes: { ...member.attributes, telegramInviteUserId: "123" },
    };
    const bob = telegramUser("456");
    const channel = { kind: "channel:telegram" as const, metadata: {} };
    const current = dynamicContextFor({
      channel,
      auth: { current: alice, initiator: alice },
    });
    const { definition, inputSchema } = await pythonTool(current);
    const code = "emit(12 * 7)";
    const makeExecution = (principal: typeof member) => {
      const execution = toolContextFor({
        channel,
        auth: { current: principal, initiator: principal },
      });
      return {
        ...execution,
        session: {
          ...execution.session,
          turn: { ...execution.session.turn, id: "turn-1" },
        },
      };
    };
    vi.mocked(runPythonAnalysis).mockResolvedValue({
      status: "ok",
      result: 84,
    });
    await expect(
      definition.execute(inputSchema.parse({ code }), makeExecution(bob))
    ).rejects.toThrow("turn has changed");
    expect(runPythonAnalysis).not.toHaveBeenCalled();
    const execution = makeExecution(alice);
    await expect(
      definition.execute(inputSchema.parse({ code }), execution)
    ).resolves.toEqual({ status: "ok", result: 84 });
    expect(runPythonAnalysis).toHaveBeenCalledExactlyOnceWith({
      code,
      files: [],
      signal: execution.abortSignal,
    });
    expect(saveAnalysisSnapshot).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  ["csv", ","],
  ["tsv", "\t"],
])(
  "passes private %s rows directly to the isolated Telegram Python execution without creating public snapshots",
  async (extension, separator) => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123,456");
    try {
      const owner = telegramUser("123");
      const auth = { current: owner, initiator: owner };
      const channel = { kind: "channel:telegram" as const, metadata: {} };
      const current = dynamicContextFor({ auth, channel });
      const { definition, inputSchema } = await pythonTool(current);
      const base = toolContextFor({ auth, channel });
      const execution = {
        ...base,
        session: { ...base.session, turn: { id: "turn-1", sequence: 0 } },
      };
      const data = Buffer.from(
        "종목" + separator + '매출\n"삼성,전자"' + separator + "42\n"
      );
      const digest = createHash("sha256")
        .update(data)
        .digest("hex")
        .slice(0, 16);
      const path = "/workspace/.eve/attachments/" + digest + "/_." + extension;
      const code = "emit(int(load_rows()[1][1]))";
      const request = inputSchema.parse({ code, uploaded_table: path });
      const readBinaryFile = vi
        .fn<() => Promise<Buffer | null>>()
        .mockResolvedValue(data);
      // SAFETY: the private-table source reader only reads binary files from the session sandbox.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const getSandbox = async () => ({ readBinaryFile }) as never;
      vi.mocked(runPythonAnalysis).mockResolvedValue({
        status: "ok",
        result: 42,
      });
      await expect(
        definition.execute(request, { ...execution, getSandbox })
      ).resolves.toEqual({ status: "ok", result: 42 });
      expect(runPythonAnalysis).toHaveBeenLastCalledWith({
        code,
        files: [
          {
            path: "telegram_upload.json",
            content: JSON.stringify([
              ["종목", "매출"],
              ["삼성,전자", "42"],
            ]),
          },
        ],
        signal: execution.abortSignal,
      });
      expect(saveAnalysisSnapshot).not.toHaveBeenCalled();
      readBinaryFile.mockResolvedValueOnce(null);
      await expect(
        definition.execute(request, { ...execution, getSandbox })
      ).resolves.toMatchObject({ status: "error" });
      const other = telegramUser("456");
      await expect(
        definition.execute(request, {
          ...execution,
          getSandbox,
          session: {
            ...execution.session,
            auth: { current: other, initiator: other },
          },
        })
      ).rejects.toThrow("turn has changed");
      expect(runPythonAnalysis).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  }
);

it("uses the active lease when running an isolated Python calculation for the registered Telegram schedule", async () => {
  const user = telegramUser("123");
  const scheduledWorker = {
    ...user,
    authenticator: "scheduled-worker",
    attributes: {
      ...user.attributes,
      conversationId: "123",
      scheduledRunId: "00000000-0000-4000-8000-000000000001",
      scheduledRunLeaseToken: "00000000-0000-4000-8000-000000000002",
    },
  };
  const channel = { kind: "channel:scheduled-run" as const, metadata: {} };
  const auth = { current: scheduledWorker, initiator: scheduledWorker };
  const { definition, inputSchema } = await pythonTool(
    dynamicContextFor({ auth, channel })
  );
  const running = toolContextFor({ auth, channel });
  const execution = {
    ...running,
    session: {
      ...running.session,
      turn: { ...running.session.turn, id: "turn-1" },
    },
  };
  const params = inputSchema.parse({ code: "emit(3)" });
  vi.mocked(isScheduledAgentRunLeaseActive)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await expect(definition.execute(params, execution)).rejects.toThrow(
    "no longer owns its run"
  );
  expect(runPythonAnalysis).not.toHaveBeenCalled();
  vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
    status: "ok",
    result: 3,
  });
  await expect(definition.execute(params, execution)).resolves.toMatchObject({
    status: "ok",
    result: 3,
  });
  expect(isScheduledAgentRunLeaseActive).toHaveBeenCalledWith(
    scheduledWorker.attributes.scheduledRunId,
    scheduledWorker.attributes.scheduledRunLeaseToken
  );
});

describe("worker Python calculations", () => {
  it.each([
    ["channel:eve", "chat-task-worker"],
    ["channel:chat-task", "scheduled-worker"],
    ["channel:chat-task", "authjs"],
    ["channel:telegram", "chat-task-worker"],
  ] as const)(
    "withholds computation on %s for %s",
    async (kind, authenticator) => {
      const user = { ...worker, authenticator };
      expect(
        await evaluateDynamic(
          dynamicPython,
          dynamicContextFor({
            auth: { current: user, initiator: user },
            channel: { kind, metadata: {} },
          })
        )
      ).toBeNull();
    }
  );

  it("offers inline calculation with the same input contract to a verified web or Telegram chat", async () => {
    const member = telegramUser("123");
    const telegram = {
      ...member,
      attributes: { ...member.attributes, telegramInviteUserId: "123" },
    };
    const web = { ...worker, authenticator: "authjs" };
    const a = await pythonTool(
      dynamicContextFor({
        channel: { kind: "channel:eve", metadata: {} },
        auth: { current: web, initiator: web },
      })
    );
    const b = await pythonTool(
      dynamicContextFor({
        channel: { kind: "channel:telegram", metadata: {} },
        auth: { current: telegram, initiator: telegram },
      })
    );
    expect(a.definition.description).toEqual(b.definition.description);
    expect(z.toJSONSchema(a.inputSchema)).toEqual(
      z.toJSONSchema(b.inputSchema)
    );
  });

  it("passes resolved datasets and the turn signal and attaches source IDs to the computed value", async () => {
    const { definition, inputSchema } = await pythonTool();
    expect(definition.availableInSubagents).toBe(false);
    const dataset = {
      id,
      filename: `${id}.json`,
      content: '[{"close":"10"}]',
      source: { url: "https://example.com/prices" },
    };
    vi.mocked(resolveAnalysisDatasets).mockResolvedValue([dataset]);
    vi.mocked(runPythonAnalysis).mockResolvedValue({ status: "ok", result: 1 });
    const execution = toolContextFor();
    await expect(
      definition.execute(inputSchema.parse(input), execution)
    ).resolves.toEqual({
      status: "ok",
      result: 1,
      dataset_ids: [id],
      dataset_sources: [{ id, source: dataset.source }],
      snapshot_id: snapshotId,
      sources: [],
    });
    expect(resolveAnalysisDatasets).toHaveBeenCalledWith(
      context,
      [id],
      execution.abortSignal,
      execution
    );
    expect(runPythonAnalysis).toHaveBeenCalledWith({
      code: input.code,
      files: [{ path: dataset.filename, content: dataset.content }],
      signal: execution.abortSignal,
    });
  });

  it("prevents execution with missing receipts and relays an execution error for correction", async () => {
    const { definition, inputSchema } = await pythonTool();
    expect(inputSchema.safeParse({ ...input, dataset_ids: [] }).success).toBe(
      true
    );
    expect(inputSchema.safeParse({ ...input, files: [] }).success).toBe(false);
    const execute = () =>
      definition.execute(inputSchema.parse(input), toolContextFor());
    await expect(execute()).resolves.toMatchObject({ status: "error" });
    expect(runPythonAnalysis).not.toHaveBeenCalled();
    vi.mocked(resolveAnalysisDatasets).mockResolvedValue([
      {
        id,
        filename: `${id}.json`,
        content: "[]",
        source: { url: "https://example.com/prices" },
      },
    ]);
    const failure = {
      status: "error" as const,
      message: "TypeError: unsupported operand",
    };
    vi.mocked(runPythonAnalysis).mockResolvedValue(failure);
    await expect(execute()).resolves.toEqual(failure);
  });

  it("computes inline arithmetic and saves the exact code without requiring a source or dataset", async () => {
    const { definition, inputSchema } = await pythonTool();
    const code = "print(3 * 5)";
    vi.mocked(runPythonAnalysis).mockResolvedValue({
      status: "ok",
      result: 15,
    });
    const execution = toolContextFor();
    const result = await definition.execute(
      inputSchema.parse({ code }),
      execution
    );
    expect(result).toMatchObject({
      status: "ok",
      result: 15,
      dataset_ids: [],
      sources: [],
      snapshot_id: snapshotId,
    });
    expect(resolveAnalysisDatasets).not.toHaveBeenCalled();
    expect(saveAnalysisSnapshot).toHaveBeenCalledWith(execution, {
      code,
      files: [],
      sources: [],
      result: 15,
    });
  });

  it("requires an exact committed public passage to attach a source", async () => {
    const url = "https://example.com/q1";
    const passage = "Q1 operating profit was 15 million won.";
    const scope = { runId: "run", turnId: "turn-1" };
    const view = viewOf([
      [
        {
          type: "model.requested",
          data: { runId: "run", owner: { turnId: "turn-1" } },
        },
        {
          type: "call.requested",
          scope,
          data: {
            callId: "read",
            owner: { runId: "run" },
            capability: { kind: "tool", name: "web_fetch" },
            input: { url },
          },
        },
        {
          type: "call.settled",
          scope,
          data: {
            callId: "read",
            outcome: "completed",
            output: {
              url,
              content: passage,
              fetchScope: { taskId: "task-1", revision: "1" },
            },
          },
        },
      ],
    ]);
    const { definition, inputSchema } = await pythonTool({ ...context, view });
    const execution = toolContextFor();
    const calc = (quote: string) =>
      definition.execute(
        inputSchema.parse({
          code: "print(15)",
          sources: [{ url, passage: quote }],
        }),
        execution
      );
    await expect(
      calc("Q1 operating profit was 50 million won.")
    ).resolves.toMatchObject({ status: "error" });
    expect(runPythonAnalysis).not.toHaveBeenCalled();
    vi.mocked(runPythonAnalysis).mockResolvedValue({
      status: "ok",
      result: 15,
    });
    await expect(calc(passage)).resolves.toMatchObject({
      status: "ok",
      result: 15,
      sources: [{ url, passage }],
    });
  });

  it("resolves an issued ref from a large committed page in the same turn into the original citation", async () => {
    const url = "https://example.com/report";
    const passage = "Operating profit reached EUR 150 million.";
    const callId = "page",
      scope = { runId: "run", turnId: "turn-1" };
    const target = toolContextFor({
      callId,
      auth: context.session.auth,
      channel: context.channel,
      sessionId: context.session.id,
    });
    const execution = {
      ...target,
      session: {
        ...target.session,
        turn: { ...target.session.turn, id: scope.turnId },
      },
    };
    const evidence = issueEvidence(target, [[passage]]);
    const [ref] = visibleEvidenceRefs(evidence)[0] ?? [];
    if (!ref) throw new Error("Missing test source ref");
    const view = viewOf([
      [
        {
          type: "model.requested",
          data: { runId: "run", owner: { turnId: scope.turnId } },
        },
        {
          type: "call.requested",
          scope,
          data: {
            callId,
            owner: { runId: "run" },
            capability: { kind: "tool", name: "web_fetch" },
            input: { url },
          },
        },
        { type: "call.settled", scope, data: { callId, outcome: "completed" } },
      ],
    ]);
    const { definition, inputSchema } = await pythonTool({ ...context, view });
    const provider = z
      .object({
        properties: z.object({
          source_refs: z.object({ items: z.record(z.string(), z.unknown()) }),
        }),
      })
      .parse(z.toJSONSchema(inputSchema));
    expect(provider.properties.source_refs.items).toEqual({ type: "string" });
    expect(
      inputSchema.safeParse({ code: "print(15)", source_refs: ["not-issued"] })
        .success
    ).toBe(false);
    expect(
      inputSchema.safeParse({
        code: "print(15)",
        sources: [{ url: "http://example.org", passage: "Quoted value" }],
      }).success
    ).toBe(false);
    const originalPage = {
      url,
      content: passage + "x".repeat(32_000),
      evidence,
      fetchScope: { taskId: "task-1", revision: "1" },
    };
    const original = vi.spyOn(originals, "readReferencedOutputs");
    original.mockResolvedValueOnce(new Map([[callId, originalPage]]));
    vi.mocked(runPythonAnalysis).mockResolvedValue({
      status: "ok",
      result: 150,
    });
    const run = (sourceRefs: string[], ctx = execution) =>
      definition.execute(
        inputSchema.parse({ source_refs: sourceRefs, code: "print(150)" }),
        ctx
      );
    const calculated = await run([ref]);
    expect(calculated).toMatchObject({
      status: "ok",
      sources: [{ url, passage }],
    });
    const projected = await definition.toModelOutput?.(calculated);
    expect(projected).toMatchObject({
      value: { result: 150, cited_refs: [{ ref, url }] },
    });
    expect(projected).not.toHaveProperty("value.sources");
    expect(original).toHaveBeenCalledWith(
      context.session.id,
      scope.turnId,
      [expect.objectContaining({ callId })],
      execution.abortSignal
    );
    original.mockResolvedValueOnce(
      new Map([
        [
          callId,
          { ...originalPage, fetchScope: { taskId: "task-1", revision: "0" } },
        ],
      ])
    );
    await expect(run([ref])).resolves.toHaveProperty("status", "error");
    original.mockResolvedValueOnce(new Map([[callId, originalPage]]));
    await expect(run([evidence.prefix + "9"])).resolves.toHaveProperty(
      "status",
      "error"
    );
    await expect(
      run([ref], {
        ...execution,
        session: { ...execution.session, id: "another-session" },
      })
    ).resolves.toHaveProperty("status", "error");
    expect(runPythonAnalysis).toHaveBeenCalledTimes(1);
    original.mockRestore();
  });

  it("reuses the saved input bytes and verified sources without a new market lookup", async () => {
    const file = { id, filename: id + ".json", content: '[["amount"],["15"]]' };
    const sources = [
      { url: "https://example.com/q1", passage: "Q1 profit was 15." },
    ];
    vi.mocked(readAnalysisSnapshot).mockResolvedValue({
      id: snapshotId,
      taskId: "previous-task",
      revision: 1,
      taskTitle: "Q1 margins",
      createdAt: "2025-03-31T00:00:00Z",
      code: "print(15)",
      files: [file],
      sources,
      result: 15,
    });
    vi.mocked(runPythonAnalysis).mockResolvedValue({
      status: "ok",
      result: 30,
    });
    const { definition, inputSchema } = await pythonTool();
    const execution = toolContextFor();
    const code =
      "import json\nprint(2 * int(json.load(open('" +
      file.filename +
      "'))[1][0]))";
    const result = await definition.execute(
      inputSchema.parse({ code, snapshot_id: snapshotId }),
      execution
    );
    expect(resolveAnalysisDatasets).not.toHaveBeenCalled();
    expect(runPythonAnalysis).toHaveBeenCalledWith({
      code,
      files: [{ path: file.filename, content: file.content }],
      signal: execution.abortSignal,
    });
    expect(saveAnalysisSnapshot).toHaveBeenCalledWith(execution, {
      code,
      files: [file],
      sources,
      result: 30,
    });
    expect(result).toMatchObject({
      status: "ok",
      result: 30,
      sources,
      dataset_ids: [id],
    });
  });
  it("does not calculate when a requested prior snapshot is unavailable", async () => {
    vi.mocked(readAnalysisSnapshot).mockResolvedValue(null);
    const { definition, inputSchema } = await pythonTool();
    await expect(
      definition.execute(
        inputSchema.parse({ code: "print(1)", snapshot_id: snapshotId }),
        toolContextFor()
      )
    ).resolves.toMatchObject({ status: "error" });
    expect(runPythonAnalysis).not.toHaveBeenCalled();
  });
});

it("delivers an entire small flat factual result with the persisted sources; keeps aggregates or arbitrary prose for review", async () => {
  const { definition, inputSchema } = await pythonTool();
  const supplied = toolContextFor({
    auth: { current: worker, initiator: worker },
    channel: context.channel,
  });
  const execution = {
    ...supplied,
    session: {
      ...supplied.session,
      turn: { ...supplied.session.turn, id: "turn-1" },
    },
  };
  const calculate = () =>
    definition.execute(
      inputSchema.parse({ ...input, deliver_values: true }),
      execution
    );
  vi.mocked(resolveAnalysisDatasets).mockResolvedValue([
    {
      id,
      filename: id + ".json",
      content: "[]",
      source: { url: "https://example.com/data" },
    },
  ]);
  vi.mocked(runPythonAnalysis).mockResolvedValue({
    status: "ok",
    result: { "2025 영업이익률 (%)": 12.5, 기준일: "2025-12-31" },
  });
  const ready = await calculate();
  expect(ready).toMatchObject({
    status: "answer_ready",
    answer:
      "- 2025 영업이익률 (%) **12.5**\n- 기준일 **2025-12-31**\n\n[example.com](https://example.com/data)",
  });
  const end = definition.endsTurn;
  if (!(end instanceof Function))
    throw new Error("Expected conditional termination");
  expect(await end(ready)).toBe(true);
  vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
    status: "ok",
    result: {
      values: { "50:50 단순평균 수익률 (%)": "0.30", "비교 차이：%p": 0 },
    },
  });
  const wrapped = await calculate();
  expect(wrapped).toMatchObject({
    status: "answer_ready",
    answer:
      "- 50:50 단순평균 수익률 (%) **0.30**\n- 비교 차이：%p **0**\n\n[example.com](https://example.com/data)",
  });
  expect(await end(wrapped)).toBe(true);
  vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
    status: "ok",
    result: {
      values: { "Δ price × quantity (T₀ → T₁)": 21, "[net] rate": "3.5" },
    },
  });
  const notation = await calculate();
  expect(notation).toMatchObject({
    status: "answer_ready",
    answer:
      "- Δ price × quantity (T₀ → T₁) **21**\n- \\[net\\] rate **3.5**\n\n[example.com](https://example.com/data)",
  });
  const table = {
    values: { "유효 건수": 2 },
    table: {
      columns: ["발생일", "5거래일 수익률 (%)"],
      rows: [
        ["2025-01-02", "0.60"],
        ["2025-01-08", -3.12],
      ],
    },
  };
  vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
    status: "ok",
    result: table,
  });
  const dated = await calculate();
  expect(dated).toMatchObject({
    status: "answer_ready",
    snapshot_id: snapshotId,
    answer:
      "- 유효 건수 **2**\n\n| 발생일 | 5거래일 수익률 (%) |\n| --- | --- |\n| 2025-01-02 | 0.60 |\n| 2025-01-08 | -3.12 |\n\n[example.com](https://example.com/data)",
  });
  expect(await end(dated)).toBe(true);
  const invalidTables: z.core.util.JSONType[] = [
    { values: { "unverified note": 1 }, extra: 2 },
    { values: { "https://fake.example": 2 } },
    { values: { "two\nlines": 2 } },
    { values: { "untrusted\u202escope": 2 } },
    { ...table, values: {} },
    { ...table, table: { ...table.table, total_rows: 3 } },
    {
      ...table,
      table: { ...table.table, rows: [["2025-01-02"], ["2025-01-08", -3.12]] },
    },
    {
      ...table,
      table: {
        ...table.table,
        rows: [
          ["2025-01-02", null],
          ["2025-01-08", -3.12],
        ],
      },
    },
    { ...table, table: { ...table.table, columns: ["date", "date"] } },
    {
      ...table,
      table: { ...table.table, columns: ["date", "value|injected"] },
    },
    {
      ...table,
      table: {
        ...table.table,
        rows: Array.from({ length: 21 }, () => ["2025-01-02", 0]),
        total_rows: 21,
      },
    },
    { ...table, truncated: true },
  ];
  for (const result of invalidTables)
    vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
      status: "ok",
      result,
    });
  const tableResults = await Promise.all(invalidTables.map(calculate));
  expect(
    tableResults.every(
      (value) =>
        value instanceof Object && "status" in value && value.status === "ok"
    )
  ).toBe(true);
  for (const result of [
    { invalid: "no data" },
    { invalid: null },
    { invalid: [12] },
    7,
  ]) {
    vi.mocked(runPythonAnalysis).mockResolvedValueOnce({
      status: "ok",
      result,
    });
  }
  const reviewed = await Promise.all([
    calculate(),
    calculate(),
    calculate(),
    calculate(),
  ]);
  expect(reviewed).toHaveLength(4);
  expect(
    reviewed.every(
      (value) =>
        value instanceof Object && "status" in value && value.status === "ok"
    )
  ).toBe(true);
});

it("keeps load_rows indices stable when a follow-up adds new inputs to saved files", async () => {
  const files = ["z", "a", "m"].map((name) => ({
    id: name,
    filename: name + ".json",
    content: JSON.stringify([name]),
  }));
  const savedFiles = files.slice(0, 2);
  const extra = files.slice(2);
  vi.mocked(readAnalysisSnapshot).mockResolvedValue({
    id: snapshotId,
    taskId: "prior",
    taskTitle: "Series comparison",
    revision: 1,
    createdAt: "2025-03-01T00:00:00Z",
    files: savedFiles,
    sources: [],
    code: "emit(load_rows(0)[0])",
    result: "z",
  });
  vi.mocked(resolveAnalysisDatasets).mockResolvedValue(extra);
  vi.mocked(runPythonAnalysis).mockResolvedValue({
    status: "ok",
    result: ["z", "a", "m"],
  });
  const { definition, inputSchema } = await pythonTool();
  const execution = toolContextFor();
  const code = "emit([load_rows(i)[0] for i in range(3)])";
  await definition.execute(
    inputSchema.parse({
      code,
      snapshot_id: snapshotId,
      dataset_ids: ["m", "z"],
    }),
    execution
  );
  expect(resolveAnalysisDatasets).toHaveBeenCalledWith(
    context,
    ["m"],
    execution.abortSignal,
    execution
  );
  expect(runPythonAnalysis).toHaveBeenCalledWith({
    code,
    files: files.map((f) => ({ path: f.filename, content: f.content })),
    signal: execution.abortSignal,
  });
  expect(vi.mocked(saveAnalysisSnapshot).mock.calls[0]?.[1].files).toEqual(
    files
  );
});
