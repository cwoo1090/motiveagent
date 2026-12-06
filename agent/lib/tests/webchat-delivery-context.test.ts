import type { SessionStreamEvent } from "eve/client";
import type { Fact } from "eve/events";
import type { sessions } from "eve/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  backfillWebChatDelivery,
  captureWebChatDelivery,
  refreshWebChatDelivery,
} from "@agent/lib/webchat-delivery-context";
import {
  canBackfillWebChatDelivery,
  recordWebChatDeliveredTurns,
} from "@db/services/webchat-delivered";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { viewOf } from "@tests/helpers/session-view";

vi.mock("@db/services/webchat-delivered");
const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));
const scope = accessScopeForUser("better-auth:ledger");
const at = "2026-11-30T08:05:00Z";
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(canBackfillWebChatDelivery).mockResolvedValue(true);
});

function turnFacts(
  t: string,
  question: string,
  final: string,
  options: {
    progress?: string;
    hiddenFinal?: string;
    chartId?: string;
    hiddenChartId?: string;
    settled?: boolean;
    owner?: string;
  } = {}
) {
  const deliveryId = `d-${t}`,
    runId = `r-${t}`,
    who = options.owner ?? scope.userId;
  const facts: Fact[] = [
    {
      type: "delivery.admitted",
      data: {
        deliveryId,
        principal: { id: who, type: "user" },
        source: { channel: "channel:eve" },
      },
    },
    {
      type: "turn.started",
      data: { turnId: t, cause: { deliveryId }, follows: null },
    },
    {
      type: "delivery.consumed",
      scope: { turnId: t },
      data: {
        deliveryId,
        turnId: t,
        parts: [{ kind: "text", text: question }],
      },
    },
    { type: "model.requested", data: { runId, owner: { turnId: t } } },
  ];
  for (const [index, text] of [
    options.progress,
    final,
    options.hiddenFinal,
  ].entries()) {
    if (!text) continue;
    const callId = `c-${t}-${String(index)}`;
    const output = {
      kind: "message",
      purpose: index === 0 ? "progress" : "final",
      text,
      ...(index === 1 && options.chartId && { chartId: options.chartId }),
      ...(index === 2 &&
        options.hiddenChartId && { chartId: options.hiddenChartId }),
    };
    facts.push(
      {
        type: "call.requested",
        scope: { turnId: t, runId },
        data: {
          callId,
          owner: { runId },
          capability: { kind: "tool", name: "send_message" },
          input: output,
        },
      },
      { type: "call.started", scope: { turnId: t, runId }, data: { callId } },
      {
        type: "call.settled",
        scope: { turnId: t, runId },
        data: { callId, outcome: "completed", output },
      }
    );
  }
  if (options.settled !== false)
    facts.push({
      type: "turn.settled",
      data: { turnId: t, outcome: "completed" },
    });
  return facts;
}

function attachFacts(facts: Fact[]) {
  const events: SessionStreamEvent[] = facts.map((fact, line) => ({
    ...fact,
    meta: { at, endOfLine: true, position: { line, index: 0 } },
  }));
  attach.mockImplementation((id) => ({
    id,
    async *stream() {
      yield* events;
    },
  }));
}

it("records only the first visible final message and genuine question; excludes progress, hidden final calls and foreign turns", async () => {
  const facts = turnFacts(
    "t",
    "Why do equipment orders matter?",
    "Only capex is known.",
    {
      progress: "Working.",
      hiddenFinal: "A second final that is not rendered.",
      chartId: "e6725d86-c0a6-4a03-aee1-20c2e49a2586",
      hiddenChartId: "23621ccf-e822-4bff-b35d-bd37c9fcba67",
    }
  );
  await captureWebChatDelivery(
    "ns",
    scope,
    "key",
    "original",
    "t",
    viewOf(
      facts.map((f) => [f]),
      at
    )
  );
  expect(recordWebChatDeliveredTurns).toHaveBeenCalledWith(
    "ns",
    scope,
    "key",
    "original",
    [
      expect.objectContaining({
        chartId: "e6725d86-c0a6-4a03-aee1-20c2e49a2586",
        question: "Why do equipment orders matter?",
        answers: ["Only capex is known."],
        originMessageIds: ["message:d-t"],
      }),
    ]
  );
  vi.mocked(recordWebChatDeliveredTurns).mockClear();
  const foreign = turnFacts("t", "Why?", "Done.", { owner: "other" });
  await captureWebChatDelivery(
    "ns",
    scope,
    "key",
    "original",
    "t",
    viewOf(
      foreign.map((f) => [f]),
      at
    )
  );
  expect(recordWebChatDeliveredTurns).not.toHaveBeenCalled();
});

it("retains only a content-free barrier when the user opted out or the delivered material contains secret values", async () => {
  for (const [question, answer] of [
    ["Don't save this. My account is private.", "Acknowledged."],
    [
      "Show my report.",
      "See https://private.example/report?token=synthetic-value",
    ],
  ] as const) {
    const facts = turnFacts("t", question, answer);
    // oxlint-disable-next-line no-await-in-loop -- Each input verifies the real post-delivery callback.
    await captureWebChatDelivery(
      "ns",
      scope,
      "key",
      "original",
      "t",
      viewOf(
        facts.map((f) => [f]),
        at
      )
    );
    expect(recordWebChatDeliveredTurns).toHaveBeenLastCalledWith(
      "ns",
      scope,
      "key",
      "original",
      [expect.objectContaining({ question: "", answers: [] })]
    );
  }
});

it("recovers the original source and recent visible turns, and holds while the owner is issuing a newer instruction", async () => {
  attachFacts([
    ...turnFacts("a", "Did capex turn into an order?", "No contract yet."),
    ...turnFacts("b", "Equipment only, please.", "Understood."),
  ]);
  await backfillWebChatDelivery("ns", scope, "key", "original", "message:d-a");
  expect(recordWebChatDeliveredTurns).toHaveBeenCalledWith(
    "ns",
    scope,
    "key",
    "original",
    [
      expect.objectContaining({ turnId: "a", answers: ["No contract yet."] }),
      expect.objectContaining({ turnId: "b", answers: ["Understood."] }),
    ],
    false
  );
  vi.mocked(recordWebChatDeliveredTurns).mockClear();
  attachFacts(turnFacts("c", "More recent question.", "New answer."));
  await expect(
    refreshWebChatDelivery("ns", scope, "key", "original", "message:d-a")
  ).resolves.toBe(true);
  expect(recordWebChatDeliveredTurns).toHaveBeenCalledWith(
    "ns",
    scope,
    "key",
    "original",
    [expect.objectContaining({ turnId: "c" })],
    false
  );
  attachFacts(turnFacts("d", "Stop following this.", "", { settled: false }));
  await expect(
    refreshWebChatDelivery("ns", scope, "key", "original", "message:d-a")
  ).resolves.toBe(false);
  vi.mocked(canBackfillWebChatDelivery).mockResolvedValue(false);
  attach.mockClear();
  await expect(
    refreshWebChatDelivery("ns", scope, "key", "original", "message:d-a")
  ).resolves.toBe(false);
  expect(attach).not.toHaveBeenCalled();
});

it("lets the development sidecar rely on durable context for the known missing workflow world, and holds other transient failures", async () => {
  attach.mockImplementation(() => {
    throw new Error(
      "Unsupported in eve: @workflow/core createWorld(). eve selects and wires the workflow world explicitly at build time."
    );
  });
  await expect(
    refreshWebChatDelivery("ns", scope, "key", "original", "message:d-a")
  ).resolves.toBe(true);
  await expect(
    backfillWebChatDelivery("ns", scope, "key", "original", "message:d-a")
  ).resolves.toBe(false);
  attach.mockImplementation(() => {
    throw new Error("unavailable");
  });
  await expect(
    refreshWebChatDelivery("ns", scope, "key", "original", "message:d-a")
  ).resolves.toBe(false);
});
