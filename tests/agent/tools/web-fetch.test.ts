import type { CallRequestedData, CallSettledData, Fact } from "eve/events";
import type * as EveTools from "eve/tools";
import type { webFetch } from "eve/tools/web_fetch";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  dynamicContextFor,
  evaluateDynamic,
  dynamicTool,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { viewOf } from "@tests/helpers/session-view";
import { toolContextFor } from "@tests/helpers/tool-context";

import { readReferencedOutputs } from "@agent/lib/python-analysis/call-outputs";

vi.mock(import("@agent/lib/python-analysis/call-outputs"), () => ({
  readReferencedOutputs: vi.fn<typeof readReferencedOutputs>(),
}));

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);

afterEach(() => {
  fetchPage.mockReset();
  vi.mocked(readReferencedOutputs).mockReset();
});

const fetchPage = vi.hoisted(() => vi.fn<typeof webFetch.execute>());

vi.mock(import("eve/tools/web_fetch"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    webFetch: { ...original.webFetch, execute: fetchPage },
  };
});

import {
  readEvidenceReferences,
  evidenceRefPrefix,
  issuedEvidence,
} from "@agent/lib/evidence-references";
import webFetchTools from "@agent/tools/web_fetch";

const url = "https://example.com/investor-results";
const page = { url, contentType: "text/html; charset=UTF-8", truncated: false };

it.each([
  [
    403,
    "Request failed with status code: 403\n\nJust a moment...\n\nEnable JavaScript and cookies to continue",
  ],
  [503, "Request failed with status code: 503"],
] as const)(
  "reports HTTP %i without returning an error page as evidence",
  async (status, content) => {
    fetchPage.mockResolvedValueOnce({ ...page, content });
    const tool = await resolveTool();
    await expect(tool.execute({ url }, toolContextFor())).rejects.toThrow(
      `Source returned HTTP ${String(status)}.`
    );
  }
);

it("preserves a source that discusses an HTTP error in the article", async () => {
  const content =
    "Quarterly results\n\nThe incident log read: Request failed with status code: 403";
  fetchPage.mockResolvedValueOnce({ ...page, content });
  const tool = await resolveTool();
  await expect(
    tool.execute({ url, focus: "results" }, toolContextFor())
  ).resolves.toEqual({ ...page, content, focus: "results" });
});

const worker = {
  authenticator: "chat-task-worker",
  attributes: { chatTaskId: "task-1", chatTaskRevision: "0" },
  principalType: "user",
  principalId: "user-1",
};
const workerExecution = toolContextFor({
  auth: { current: worker, initiator: worker },
});
const fetched = {
  ...page,
  content: "Revenue rose 4%.",
  fetchScope: { taskId: "task-1", revision: "0" },
};
const candidate = { url, reuseFetchedPage: true, focus: "Cash" };

async function resolveTool(execution = toolContextFor(), facts: Fact[] = []) {
  const context = dynamicContextFor({
    auth: execution.session.auth,
    sessionId: execution.session.id,
    view: viewOf([facts]),
  });
  return dynamicTool(
    await evaluateDynamic(webFetchTools, {
      ...context,
      turn: { id: execution.session.turn.id, status: "running", input: [] },
    }),
    "web_fetch"
  );
}

function fetchedPage(
  requested: Pick<CallRequestedData, "input" | "inputRef"> = { input: { url } },
  settled: Pick<CallSettledData, "outcome" | "output" | "outputRef"> = {
    outcome: "completed",
    output: fetched,
  },
  turnId = workerExecution.session.turn.id
): Fact[] {
  const runId = "run-1";
  const scope = { runId, turnId };
  const callId = "fetch-1";
  return [
    { type: "model.requested", data: { runId, owner: { turnId } } },
    {
      type: "call.requested",
      scope,
      data: {
        callId,
        owner: { runId },
        capability: { kind: "tool", name: "web_fetch" },
        ...requested,
      },
    },
    { type: "call.settled", scope, data: { callId, ...settled } },
  ];
}

it("issues compact references for exact web evidence in a comparison worker", async () => {
  const caller = {
    ...worker,
    attributes: { ...worker.attributes, sourceComparison: "true" },
  };
  const execution = toolContextFor({
    auth: { current: caller, initiator: caller },
    callId: "read-q3",
    sessionId: "q3",
  });
  const tool = await resolveTool(execution);
  const content =
    "Consolidated results (USD million)\n| Quarter | Sales | Operating profit |\n| 2025 Q3 | 500 | 25 |";
  fetchPage.mockResolvedValueOnce({ ...page, content });
  const result = await tool.execute(
    { url, questions: ["2025 Q3 Sales"] },
    execution
  );
  const raw = z.object({ evidence: issuedEvidence }).parse(result);
  const refs = readEvidenceReferences("q3", "read-q3", url, raw.evidence);
  const ref = evidenceRefPrefix("q3", "read-q3") + "1";
  expect(refs).toEqual([{ ref, url, passage: content }]);
  expect(readEvidenceReferences("other", "read-q3", url, raw.evidence)).toEqual(
    []
  );
  expect(readEvidenceReferences("q3", "other", url, raw.evidence)).toEqual([]);
  const visible = await tool.toModelOutput?.(result);
  expect(visible).toMatchObject({
    value: { evidence_refs: [[ref]], excerpts: [content] },
  });
  expect(visible).not.toHaveProperty("value.evidence");
});

it("rereads different passages from the worker's full page without another network request", async () => {
  const content = [
    "Revenue rose 4%.",
    "The report covers operations across the group. ".repeat(60),
    "Cash exceeded $12 million.",
  ].join("\n\n");
  fetchPage.mockResolvedValueOnce({ ...page, content });
  const first = await resolveTool(workerExecution);
  const input = { url, focus: "Revenue" };
  const result = await first.execute(input, workerExecution);
  expect(JSON.stringify(await first.toModelOutput?.(result))).not.toContain(
    "Cash exceeded"
  );
  const history = fetchedPage(
    { input },
    { outcome: "completed", output: z.json().parse(result) }
  );
  const next = await resolveTool(workerExecution, history);
  const reread = await next.execute(candidate, workerExecution);
  expect(reread).toHaveProperty("originalFetchCallId", "fetch-1");
  const visible = await next.toModelOutput?.(reread);
  expect(visible).toMatchObject({
    value: { reusedFetchedPage: true, matchedFocus: true },
  });
  expect(JSON.stringify(visible)).toContain("Cash exceeded $12 million.");
  expect(JSON.stringify(visible)).not.toContain("Revenue rose 4%.");
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it("reads multiple issues in one fetch and can reselect them from an explicitly reused same-revision page", async () => {
  const questions = [
    "subscription renewals",
    "inventory balance",
    "factory locations",
  ];
  const content = [
    "Subscription renewals increased to 72%.",
    "Group-wide accounting policies applied. ".repeat(95),
    "The inventory balance was EUR 8 million.",
  ].join("\n\n");
  const first = await resolveTool(workerExecution);
  if (!(first.inputSchema instanceof z.ZodType))
    throw new Error("Missing web_fetch schema.");
  expect(
    first.inputSchema.safeParse({ url, questions, focus: "earnings" }).success
  ).toBe(false);
  fetchPage.mockResolvedValueOnce({ ...page, content });
  const result = await first.execute({ url, questions }, workerExecution);
  expect(fetchPage).toHaveBeenCalledWith(
    { url, format: "markdown" },
    workerExecution
  );
  expect(await first.toModelOutput?.(result)).toMatchObject({
    value: {
      questionMatches: [
        { question: "subscription renewals", passageIndexes: [0] },
        { question: "inventory balance", passageIndexes: [1] },
        { question: "factory locations", passageIndexes: [] },
      ],
    },
  });
  const next = await resolveTool(
    workerExecution,
    fetchedPage(
      { input: { url, questions } },
      { outcome: "completed", output: z.json().parse(result) }
    )
  );
  const reread = await next.execute(
    {
      url,
      reuseFetchedPage: true,
      questions: ["inventory balance", "dividend"],
    },
    workerExecution
  );
  expect(reread).toHaveProperty("originalFetchCallId", "fetch-1");
  expect(await next.toModelOutput?.(reread)).toMatchObject({
    value: {
      questionMatches: [
        { question: "inventory balance", passageIndexes: [0] },
        { question: "dividend", passageIndexes: [] },
      ],
    },
  });
  const single = await next.execute(
    { url, reuseFetchedPage: true, focus: "Subscription renewals" },
    workerExecution
  );
  const rendered = await next.toModelOutput?.(single);
  expect(rendered).not.toHaveProperty("value.questionMatches");
  expect(JSON.stringify(rendered)).toContain("72%");
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it("reuses a large committed page with fresh refs for the new selection", async () => {
  const content =
    "General quarterly overview. ".repeat(800) +
    "\n\nQuarter ended 2025-09-30 | R&D expense in EUR millions | 280";
  const firstExecution = toolContextFor({
    auth: workerExecution.session.auth,
    callId: "fetch-1",
  });
  fetchPage.mockResolvedValueOnce({ ...page, content });
  const initial = await (
    await resolveTool(firstExecution)
  ).execute({ url, focus: "overview" }, firstExecution);
  const prior = z.json().parse(initial);
  expect(JSON.stringify(prior).length).toBeGreaterThan(16_384);
  const history = fetchedPage(
    { input: { url, focus: "overview" } },
    { outcome: "completed", outputRef: { ref: "page" } }
  );
  vi.mocked(readReferencedOutputs).mockResolvedValueOnce(
    new Map([["fetch-1", prior]])
  );
  const next = await resolveTool(workerExecution, history);
  const result = await next.execute(
    { url, focus: "R&D expense", reuseFetchedPage: true },
    workerExecution
  );
  expect(result).toHaveProperty("originalFetchCallId", "fetch-1");
  const raw = z.object({ evidence: issuedEvidence }).parse(result);
  const refs = readEvidenceReferences(
    workerExecution.session.id,
    workerExecution.callId,
    url,
    raw.evidence
  );
  expect(
    refs.some((source) =>
      source.passage.includes("expense in EUR millions | 280")
    )
  ).toBe(true);
  expect(
    readEvidenceReferences(
      workerExecution.session.id,
      "fetch-1",
      url,
      raw.evidence
    )
  ).toEqual([]);
  expect(await next.toModelOutput?.(result)).toMatchObject({
    value: {
      reusedFetchedPage: true,
      evidence_refs: refs.map(({ ref }) => [ref]),
    },
  });
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it.each([
  ["a normal freshness request", fetchedPage(), { url }],
  ["a different URL", fetchedPage(), { ...candidate, url: url + "?year=2025" }],
  ["a different format", fetchedPage(), { ...candidate, format: "text" }],
  ["a different timeout", fetchedPage(), { ...candidate, timeout: 2 }],
  ["a previous turn", fetchedPage(undefined, undefined, "old-turn"), candidate],
  ["a failed call", fetchedPage(undefined, { outcome: "failed" }), candidate],
  [
    "an input reference",
    fetchedPage({ inputRef: { ref: "input" } }),
    candidate,
  ],
  [
    "an unavailable committed page",
    fetchedPage(undefined, {
      outcome: "completed",
      outputRef: { ref: "page" },
    }),
    candidate,
  ],
  ...[
    ["a truncated page", { ...fetched, truncated: true }],
    ["a different output URL", { ...fetched, url: url + "/other" }],
    [
      "an earlier task revision",
      { ...fetched, fetchScope: { taskId: "task-1", revision: "1" } },
    ],
    [
      "a different task",
      { ...fetched, fetchScope: { taskId: "task-2", revision: "0" } },
    ],
  ].map(
    ([name, output]) =>
      [
        name,
        fetchedPage(undefined, { outcome: "completed", output }),
        candidate,
      ] as const
  ),
] as const)("fetches fresh content for %s", async (_name, facts, input) => {
  vi.mocked(readReferencedOutputs).mockResolvedValue(new Map());
  fetchPage.mockResolvedValueOnce({ ...page, content: "Updated report" });
  const tool = await resolveTool(workerExecution, facts);
  const result = await tool.execute(input, workerExecution);
  expect(result).toMatchObject({ content: "Updated report" });
  expect(result).not.toHaveProperty("reusedFetchedPage");
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it.each(["better-auth", "scheduled-worker", "source-comparison"])(
  "omits the snapshot option for %s",
  async (mode) => {
    const caller =
      mode === "source-comparison"
        ? {
            ...worker,
            attributes: { ...worker.attributes, sourceComparison: "true" },
          }
        : { ...worker, authenticator: mode };
    const tool = await resolveTool(
      toolContextFor({ auth: { current: caller, initiator: caller } })
    );
    if (!(tool.inputSchema instanceof z.ZodType))
      throw new Error("Expected web_fetch schema.");
    expect(tool.inputSchema.safeParse(candidate).success).toBe(false);
    expect(tool.inputSchema.safeParse({ url }).success).toBe(true);
  }
);
