import type { SessionStreamEvent } from "eve/client";
import type { DeliverySource, Fact } from "eve/events";
import type { sessions } from "eve/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { filingPassageGap } from "@agent/lib/filings/passage-runs";
import {
  capturePersonalNoteTurn,
  captureWorkerPublicSources,
  listPersonalNoteEvidence,
  resolvePersonalNoteEvidence,
} from "@agent/lib/personal-note-evidence";
import { isSessionOwned } from "@db/services/sessions";
import { toolContextFor } from "@tests/helpers/tool-context";
import { viewOf } from "@tests/helpers/session-view";

const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));
vi.mock("@db/services/sessions", () => ({
  isSessionOwned: vi.fn<typeof isSessionOwned>(),
}));

const caller = {
  authenticator: "authjs",
  principalType: "user",
  principalId: "user-1",
  attributes: { workspaceId: "private-1" },
} as const;
const context = toolContextFor({
  auth: { current: caller, initiator: caller },
});
const { id: turnId } = context.session.turn;
const scope = { runId: "r", turnId };

function delivery(
  id: string,
  text: string,
  source: DeliverySource = { channel: "channel:eve" },
  actor: string = caller.principalId
): Fact[] {
  return [
    {
      type: "delivery.admitted",
      data: { deliveryId: id, source, principal: { id: actor, type: "user" } },
    },
    {
      type: "delivery.consumed",
      scope: { turnId },
      data: {
        deliveryId: id,
        turnId,
        parts: [{ kind: "text", text }],
        history: [{ role: "user", text: "Synthetic import." }],
      },
    },
  ];
}

function fetchFacts(
  callId: string,
  url: string,
  content: string,
  outcome: "completed" | "failed" = "completed",
  requestedUrl = url,
  fetchScope?: { taskId: string; revision: string },
  read?: { focus?: string; questions?: string[]; originalFetchCallId?: string }
): Fact[] {
  return [
    {
      type: "call.requested",
      scope,
      data: {
        callId,
        owner: { runId: "r" },
        capability: { kind: "tool", name: "web_fetch" },
        input: {
          url: requestedUrl,
          ...(read?.focus && { focus: read.focus }),
          ...(read?.questions && { questions: read.questions }),
          ...(read?.originalFetchCallId && { reuseFetchedPage: true }),
        },
      },
    },
    {
      type: "call.settled",
      scope,
      data: {
        callId,
        outcome,
        output: {
          url,
          content,
          contentType: "text/html",
          truncated: false,
          ...(fetchScope && { fetchScope }),
          ...(read?.focus && { focus: read.focus }),
          ...(read?.questions && { questions: read.questions }),
          ...(read?.originalFetchCallId && {
            reusedFetchedPage: true,
            originalFetchCallId: read.originalFetchCallId,
          }),
        },
      },
    },
  ];
}

it("takes only cited public passages actually fetched by this research task revision", () => {
  const page = "https://issuer.example/quarterly";
  const stamp = { taskId: "task", revision: "2" };
  const facts: Fact[] = [
    { type: "model.requested", data: { runId: "r", owner: { turnId } } },
    ...fetchFacts(
      "current",
      page,
      "The signed order totaled 8 million.",
      "completed",
      page,
      stamp
    ),
    ...fetchFacts("previous", page, "Obsolete figure.", "completed", page, {
      ...stamp,
      revision: "1",
    }),
    ...fetchFacts("other-task", page, "Wrong assignment.", "completed", page, {
      ...stamp,
      taskId: "other",
    }),
    ...fetchFacts("failure", page, "Error payload.", "failed", page, stamp),
    ...fetchFacts(
      "unrelated",
      "https://issuer.example/other",
      "Other topic.",
      "completed",
      "https://issuer.example/other",
      stamp
    ),
  ];
  const view = viewOf(facts.map((fact) => [fact]));
  const selected = captureWorkerPublicSources(
    view,
    "worker",
    "task",
    2,
    `공시는 900만원이라고 합니다. [공시](${page}#:~:text=order)입니다.`
  );
  expect(selected).toEqual([
    expect.objectContaining({
      kind: "tool_result",
      sessionId: "worker",
      sourceId: "call:current",
      url: page,
      text: "The signed order totaled 8 million.",
    }),
  ]);
  expect(
    captureWorkerPublicSources(
      view,
      "worker",
      "task",
      2,
      `[unsupported cited text](${page}#:~:text=not%20in%20this%20filing)`
    )
  ).toEqual([]);
  expect(
    captureWorkerPublicSources(
      view,
      "worker",
      "task",
      2,
      `[different document](${page}-correction)`
    )
  ).toEqual([]);
});

it("captures a cited multi-question web excerpt by its original read and excludes unavailable text", () => {
  const page = "https://example.org/survey-methods";
  const stamp = { taskId: "survey", revision: "2" };
  const opening = "The survey design was preregistered in September.";
  const ending = "Each panel member signed informed consent.";
  const content = [
    opening,
    "The archive contains background reading. ".repeat(90),
    ending,
  ].join("\n\n");
  const facts: Fact[] = [
    { type: "model.requested", data: { runId: "r", owner: { turnId } } },
    ...fetchFacts("initial", page, content, "completed", page, stamp, {
      focus: "survey design",
    }),
    ...fetchFacts("batch", page, content, "completed", page, stamp, {
      questions: ["informed consent", "census weights"],
      originalFetchCallId: "initial",
    }),
  ];
  const view = viewOf(facts.map((fact) => [fact]));
  const citation = (text: string) =>
    `[survey](${page}#:~:text=${encodeURIComponent(text)})`;
  const sources = captureWorkerPublicSources(
    view,
    "worker",
    "survey",
    2,
    citation(ending)
  );
  expect(sources.map((source) => source.text).join(" ")).toContain(ending);
  expect(sources.every((source) => source.sourceId === "call:initial")).toBe(
    true
  );
  expect(
    captureWorkerPublicSources(
      view,
      "worker",
      "survey",
      2,
      citation("census weights")
    )
  ).toEqual([]);
});

it("matches two focused readings of the same disclosure to the original network result", () => {
  const page = "https://issuer.example/earnings";
  const stamp = { taskId: "task", revision: "4" };
  const beginning = "Revenue rose four percent.";
  const ending = "Signed supplier orders totaled twelve million dollars.";
  const content = [
    beginning,
    "The report covers the group. ".repeat(100),
    ending,
  ].join("\n\n");
  const facts: Fact[] = [
    { type: "model.requested", data: { runId: "r", owner: { turnId } } },
    ...fetchFacts("network", page, content, "completed", page, stamp, {
      focus: "Revenue",
    }),
    ...fetchFacts("later-focus", page, content, "completed", page, stamp, {
      focus: "Signed supplier orders",
      originalFetchCallId: "network",
    }),
    ...fetchFacts("another-focus", page, content, "completed", page, stamp, {
      focus: "Signed supplier orders",
      originalFetchCallId: "network",
    }),
    ...fetchFacts(
      "counterfeit",
      page,
      content + " Fabricated event.",
      "completed",
      page,
      stamp,
      { focus: "Fabricated event", originalFetchCallId: "network" }
    ),
    ...fetchFacts("no-origin", page, content, "completed", page, stamp, {
      focus: "The report covers",
      originalFetchCallId: "missing",
    }),
    ...fetchFacts(
      "other-revision",
      page,
      content,
      "completed",
      page,
      { ...stamp, revision: "5" },
      { focus: "Signed supplier orders", originalFetchCallId: "network" }
    ),
  ];
  const view = viewOf(facts.map((fact) => [fact]));
  const capture = (answer: string, revision = 4) =>
    captureWorkerPublicSources(view, "worker", stamp.taskId, revision, answer);
  const citation = (text: string) =>
    `[disclosure](${page}#:~:text=${encodeURIComponent(text)})`;
  for (const result of [
    capture([beginning, ending].map(citation).join(" ")),
    capture(page),
  ]) {
    expect(result.some((source) => source.text.includes(beginning))).toBe(true);
    expect(result.some((source) => source.text.includes(ending))).toBe(true);
    expect(result.every((source) => source.sourceId === "call:network")).toBe(
      true
    );
    expect(new Set(result.map((source) => source.text)).size).toBe(
      result.length
    );
  }
  expect(capture(`[wrong](${page}#:~:text=Fabricated%20event)`)).toEqual([]);
  expect(capture(page, 5)).toEqual([]);
  const fromOriginalOnly = viewOf(facts.slice(0, 3).map((fact) => [fact]));
  expect(
    captureWorkerPublicSources(
      fromOriginalOnly,
      "worker",
      stamp.taskId,
      4,
      citation(ending)
    )
  ).toEqual([]);
});

function stream(facts: readonly Fact[]) {
  const events: SessionStreamEvent[] = facts.map((fact, line) => ({
    ...fact,
    meta: {
      at: "2026-11-30T12:00:00Z",
      position: { line, index: 0 },
      endOfLine: true,
    },
  }));
  attach.mockImplementation((id) => ({
    id,
    async *stream({ startIndex = 0 } = {}) {
      yield* events.slice(startIndex);
    },
  }));
}

it("retains verified OpenDART source passages for a direct note and for its winning worker revision", () => {
  const receiptId = "20261130000213";
  const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
  const documentUrl = `https://dart.fss.or.kr/report/viewer.do?rcpNo=${receiptId}&dcmNo=321`;
  const retrievedAt = "2026-11-30T07:00:00Z";
  const text = "계약금액 2,000,000,000원";
  function read(
    callId: string,
    receipt: string,
    revision: string,
    name = "read_filing"
  ): Fact[] {
    return [
      {
        type: "call.requested",
        scope,
        data: {
          callId,
          owner: { runId: "r" },
          capability: { kind: "tool", name },
          input: { receiptId: receipt },
        },
      },
      {
        type: "call.settled",
        scope,
        data: {
          callId,
          outcome: "completed",
          output: {
            receiptId,
            url,
            documentUrl,
            source: "dart_viewer",
            retrievedAt,
            truncated: false,
            passages: [text],
            fetchScope: { taskId: "t", revision },
          },
        },
      },
    ];
  }
  const base: Fact[] = [
    ...delivery("question", "계약 규모를 기억해 줘."),
    { type: "model.requested", data: { runId: "r", owner: { turnId } } },
    ...read("filing", receiptId, "2"),
    ...read("different", "20261130000215", "2"),
    ...read("listed", receiptId, "2", "search_filings"),
  ];
  const direct = capturePersonalNoteTurn(
    viewOf(base.map((fact) => [fact])),
    context.session.id,
    turnId,
    caller.principalId
  );
  const expected = {
    kind: "tool_result",
    sessionId: context.session.id,
    sourceId: "call:filing",
    toolName: "read_filing",
    url,
    observedAt: retrievedAt,
    text,
  };
  expect(direct).toMatchObject({
    sources: [{ kind: "user_message" }, expected],
  });
  const view = viewOf(
    [...base, ...read("stale", receiptId, "1")].map((fact) => [fact])
  );
  expect(
    captureWorkerPublicSources(
      view,
      context.session.id,
      "t",
      2,
      `[공시](${documentUrl})`
    )
  ).toEqual([expected]);
  expect(
    captureWorkerPublicSources(view, context.session.id, "t", 3, url)
  ).toEqual([]);
  expect(
    captureWorkerPublicSources(
      view,
      context.session.id,
      "t",
      2,
      url.replace(receiptId, "20261130000215")
    )
  ).toEqual([]);
});

beforeEach(() => {
  vi.mocked(isSessionOwned).mockReset().mockResolvedValue(true);
  attach.mockReset();
});

it("retains the continuous runs from a unique search read and ignores listings, mismatches and stale workers", async () => {
  const receiptId = "20261130000215";
  const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
  const retrievedAt = "2026-11-30T07:00:00Z";
  const passage = "계약 상대방은 시험 기업입니다.";
  const later = "지급일은 12월 18일입니다.";
  function searched(
    id: string,
    readFocus: string,
    itemReceipt: string,
    totalCount: number,
    revision: string
  ): Fact[] {
    return [
      {
        type: "call.requested",
        scope,
        data: {
          callId: id,
          owner: { runId: "r" },
          capability: { kind: "tool", name: "search_filings" },
          input: { readFocus },
        },
      },
      {
        type: "call.settled",
        scope,
        data: {
          callId: id,
          outcome: "completed",
          output: {
            status: "ok",
            page: 1,
            totalPages: 1,
            totalCount,
            nextPage: null,
            items: [{ receiptId: itemReceipt, url }],
            document: {
              receiptId,
              url,
              documentUrl: url,
              retrievedAt,
              passages: [passage + filingPassageGap + later],
              source: "opendart",
              truncated: false,
              fetchScope: { taskId: "t", revision },
            },
          },
        },
      },
    ];
  }
  const primary: Fact[] = [
    ...delivery("question", "이 회사 계약을 확인해줘."),
    { type: "model.requested", data: { runId: "r", owner: { turnId } } },
    ...searched("with-document", "계약상대방", receiptId, 1, "2"),
    ...searched("multi", "계약상대방", receiptId, 7, "2"),
    ...searched("listed", " ", receiptId, 1, "2"),
    ...searched("wrong-receipt", "계약상대방", "20261130000216", 1, "2"),
  ];
  const direct = capturePersonalNoteTurn(
    viewOf(primary.map((fact) => [fact])),
    context.session.id,
    turnId,
    caller.principalId
  );
  const expected = {
    kind: "tool_result",
    sessionId: context.session.id,
    sourceId: "call:with-document",
    toolName: "search_filings",
    url,
    observedAt: retrievedAt,
    text: passage,
  };
  expect(direct).toMatchObject({
    sources: [{ kind: "user_message" }, expected, { ...expected, text: later }],
  });
  const view = viewOf(
    [...primary, ...searched("old", "계약상대방", receiptId, 1, "1")].map(
      (fact) => [fact]
    )
  );
  expect(
    captureWorkerPublicSources(view, context.session.id, "t", 2, url)
  ).toEqual([expected, { ...expected, text: later }]);
  const marked = passage + filingPassageGap + later;
  stream(primary);
  const select = (quote: string) =>
    resolvePersonalNoteEvidence(context, [
      { sourceId: expected.sourceId, quote },
    ]);
  await expect(select(later)).resolves.toEqual([{ ...expected, text: later }]);
  await expect(select(marked)).rejects.toThrow("verbatim");
  await expect(select(passage + "\n" + later)).rejects.toThrow("verbatim");
  const link = url + "#:~:text=" + encodeURIComponent(marked);
  expect(
    captureWorkerPublicSources(view, context.session.id, "t", 2, link)
  ).toEqual([]);
  expect(
    captureWorkerPublicSources(view, context.session.id, "t", 3, url)
  ).toEqual([]);
  expect(
    captureWorkerPublicSources(view, context.session.id, "other", 2, url)
  ).toEqual([]);
});

describe("WebChat personal note evidence", () => {
  function capture(facts: Fact[]) {
    return capturePersonalNoteTurn(
      viewOf(
        facts.map((fact) => [fact]),
        "2026-11-30T12:00:00Z"
      ),
      context.session.id,
      turnId,
      caller.principalId
    );
  }

  it("takes a bounded snapshot from the delivered turn, with its exact user and tool evidence", () => {
    const userText =
      "I study the device maker's orders, including cancellations.";
    const url = "https://issuer.example/report";
    const passages = "Orders rose while cancellations fell.";
    const facts: Fact[] = [
      ...delivery("question", userText),
      ...delivery(
        "foreign",
        "Different user",
        { channel: "channel:eve" },
        "other"
      ),
      { type: "model.requested", data: { runId: "r", owner: { turnId } } },
      ...Array.from({ length: 12 }, (_, i) =>
        fetchFacts(`f${String(i)}`, url, passages)
      ).flat(),
    ];
    const result = capture(facts);
    if (result.suppress) throw new Error("Expected turn evidence.");
    const captured = result.sources;
    expect(captured).toHaveLength(8);
    expect(captured[0]).toEqual({
      kind: "user_message",
      sessionId: context.session.id,
      sourceId: "message:question",
      observedAt: "2026-11-30T12:00:00Z",
      text: userText,
    });
    expect(captured[1]).toMatchObject({
      kind: "tool_result",
      url,
      toolName: "web_fetch",
      text: passages,
    });
    expect(captured.every((source) => source.text !== "Different user")).toBe(
      true
    );
    expect(attach).not.toHaveBeenCalled();
  });

  it.each([
    "이번 질문은 기억하지 마. 장비 발주만 확인해줘.",
    "기억에서 지워 주세요",
    "Keep this off the record.",
    "Don't save this even if it sounds important.",
    "Could you forget the last thing I told you?",
  ])(
    "returns a payload-free cutoff for an explicit retention restriction",
    (text) => {
      expect(
        capture([
          ...delivery("allowed", "My long-term research priority is margins."),
          ...delivery("private", text),
          { type: "model.requested", data: { runId: "r", owner: { turnId } } },
          ...fetchFacts("fetch", "https://issuer.example/", "Margins rose."),
        ])
      ).toEqual({ suppress: true, observedAt: "2026-11-30T12:00:00Z" });
    }
  );

  it.each([
    "my password is fixture-only",
    "Send this to private@example.org",
    "a".repeat(4_001),
  ])(
    "skips a sensitive or oversized turn without suppressing older notes",
    (text) => {
      expect(
        capture([...delivery("a", "My thesis."), ...delivery("b", text)])
      ).toEqual({ suppress: false, sources: [] });
    }
  );

  it("leaves ordinary statements using the word 'forget' eligible", () => {
    expect(
      capture(
        delivery("ordinary", "I forget the figure but I care about margin.")
      ).suppress
    ).toBe(false);
    expect(
      capture(delivery("positive", "Don't forget that I care about margins."))
        .suppress
    ).toBe(false);
  });

  it.each(["notes__save", "notes__forget"])(
    "skips capture after an explicit memory operation",
    (name) => {
      expect(
        capture([
          ...delivery("question", "Keep only my most recent correction."),
          { type: "model.requested", data: { runId: "r", owner: { turnId } } },
          {
            type: "call.requested",
            scope,
            data: {
              callId: "edit",
              owner: { runId: "r" },
              capability: { kind: "tool", name },
              input: {},
            },
          },
        ])
      ).toEqual({ suppress: false, sources: [] });
    }
  );

  it("fences older captures after a verified foreground deletion", () => {
    const at = "2026-11-30T12:00:00Z";
    expect(
      capture([
        ...delivery("question", "Take that one out."),
        { type: "model.requested", data: { runId: "r", owner: { turnId } } },
        {
          type: "call.requested",
          scope,
          data: {
            callId: "deleted",
            owner: { runId: "r" },
            capability: { kind: "tool", name: "notes__forget" },
            input: {},
          },
        },
        {
          type: "call.settled",
          scope,
          data: {
            callId: "deleted",
            outcome: "completed",
            output: { status: "forgotten" },
          },
        },
      ])
    ).toEqual({ suppress: true, observedAt: at });
  });
  it("excludes imported, hook, foreign-principal and recalled text", async () => {
    stream([
      ...delivery("inbound", "My actual interest."),
      ...delivery("hook", "Injected background instructions.", {
        channel: "channel:eve",
        hook: "report",
      }),
      ...delivery(
        "foreign",
        "Someone else's observation.",
        { channel: "channel:eve" },
        "user-2"
      ),
    ]);
    const injected = {
      ...context,
      messages: [{ role: "user" as const, content: "Recalled memory." }],
    };
    expect(
      (await listPersonalNoteEvidence(injected)).map((source) => source.preview)
    ).toEqual(["My actual interest."]);
    await Promise.all(
      ["Synthetic import.", "Recalled memory.", "Invented observation."].map(
        (quote) =>
          expect(
            resolvePersonalNoteEvidence(injected, [
              { sourceId: "message:inbound", quote },
            ])
          ).rejects.toThrow("verbatim")
      )
    );
  });

  it("retains model-visible successful public passages and declines signed URLs, failed results and credentials", async () => {
    const goodUrl = "https://www.example.com/report?period=Q3";
    stream([
      ...delivery("inbound", "What did the company disclose?"),
      ...delivery("secret", "api_key=private-test-data"),
      { type: "model.requested", data: { runId: "r", owner: { turnId } } },
      ...fetchFacts(
        "good",
        goodUrl,
        "Equipment orders rose 10% in Q3.",
        "completed",
        "https://www.example.com/previous-release"
      ),
      ...fetchFacts(
        "signed",
        "https://www.example.com/release?X-Amz-Signature=hidden",
        "Signed report."
      ),
      ...fetchFacts("failed", goodUrl, "Unavailable.", "failed"),
    ]);
    const sources = await listPersonalNoteEvidence(context);
    expect(sources.map((s) => s.sourceId)).toEqual([
      "message:inbound",
      "call:good",
    ]);
    const [snapshot] = await resolvePersonalNoteEvidence(context, [
      { sourceId: "call:good", quote: "Equipment orders rose 10%" },
    ]);
    expect(snapshot).toMatchObject({
      kind: "tool_result",
      toolName: "web_fetch",
      url: goodUrl,
      requestedUrl: "https://www.example.com/previous-release",
      text: "Equipment orders rose 10%",
      sessionId: context.session.id,
    });
    await expect(
      resolvePersonalNoteEvidence(context, [
        { sourceId: "call:good", quote: "Equipment orders rose 12%" },
      ])
    ).rejects.toThrow("verbatim");
  });

  it("checks session ownership before reading any events", async () => {
    vi.mocked(isSessionOwned).mockResolvedValue(false);
    expect(await listPersonalNoteEvidence(context)).toEqual([]);
    expect(attach).not.toHaveBeenCalled();
  });
});
