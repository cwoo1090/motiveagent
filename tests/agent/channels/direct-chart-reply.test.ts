import { previousChartMessages } from "@agent/lib/market-quotes/chart-delivery";
import { dynamicContextFor } from "@tests/helpers/dynamic";
import { expect, it } from "vitest";
import type { Fact } from "eve/events";
import {
  chartOnlyResult,
  deliveredChart,
  endsChartTurn,
} from "@shared/chat/chart-reply";
import { sentMessages } from "@shared/chat/webchat-deliveries";
import { completedTelegramReply } from "@agent/lib/telegram-reply";
import { viewOf } from "@tests/helpers/session-view";

const scope = { turnId: "turn", runId: "run" };
const id = "aec2b029-8798-4b62-b29d-1c6439fa8691";
const chart = {
  status: "chart_ready",
  delivery: "chart_only",
  text: "Chart caption",
  id,
};

function view(
  tools: string[],
  outcome: "completed" | "cancelled" = "completed"
) {
  const { turnId, runId } = scope;
  const deliveryId = "incoming";
  const facts: Fact[] = [
    {
      type: "delivery.admitted",
      data: {
        deliveryId,
        principal: { type: "user", id: "alice" },
        source: { channel: "channel:eve" },
      },
    },
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId }, follows: null },
    },
    {
      type: "delivery.consumed",
      data: {
        turnId,
        deliveryId,
        parts: [{ kind: "text", text: "Chart please" }],
      },
    },
    { type: "model.requested", data: { runId, owner: { turnId } } },
  ];
  for (const [i, name] of tools.entries()) {
    const callId = "call-" + String(i);
    facts.push(
      {
        type: "call.requested",
        scope,
        data: { callId, owner: { runId }, capability: { kind: "tool", name } },
      },
      {
        type: "call.settled",
        scope,
        data: { callId, outcome: "completed", output: chart },
      }
    );
  }
  facts.push(
    {
      type: "model.settled",
      data: { runId, outcome: "completed", finishReason: "tool-calls" },
    },
    { type: "turn.settled", data: { turnId, outcome, reply: [] } }
  );
  return viewOf(facts.map((fact) => [fact]));
}

it.each(["create_price_chart", "annotate_price_chart"])(
  "publishes one verified %s chart in both channel projections",
  (name) => {
    const session = view([name]);
    expect(completedTelegramReply(session, scope.turnId)).toEqual({
      text: chart.text,
      chartId: id,
    });
    const bubbles = sentMessages(session).get("turn:assistant");
    expect(bubbles).toHaveLength(1);
    expect(bubbles?.[0]).toMatchObject({
      chart: { id },
      purpose: "final",
      parts: [{ type: "text", text: chart.text }],
    });
  }
);

it("rejects terminal-looking outputs in mixed, cancelled or unrelated runs", () => {
  for (const session of [
    view(["annotate_price_chart", "get_market_quote"]),
    view(["create_price_chart"], "cancelled"),
    view(["some_other_tool"]),
  ]) {
    expect(deliveredChart(session, scope.turnId)).toBeNull();
    expect(completedTelegramReply(session, scope.turnId)).toBeNull();
    expect(
      sentMessages(session)
        .get("turn:assistant")
        ?.some((message) => message.chart)
    ).toBeFalsy();
  }
});

it("keeps evidence in mixed steps and falls back before a receipt exceeds the session projection limit", () => {
  const base = {
    status: "chart_ready",
    id,
    text: chart.text,
    evidence: { value: "grounded evidence" },
  } as const;
  const ready = chartOnlyResult(base);
  expect(ready.evidence).toEqual(base.evidence);
  expect(endsChartTurn(ready, { toolCallCount: 2 })).toBe(false);
  expect(endsChartTurn(ready, { toolCallCount: 1 })).toBe(true);
  const large = chartOnlyResult({
    ...base,
    evidence: { value: "x".repeat(16_384) },
  });
  expect(endsChartTurn(large, { toolCallCount: 1 })).toBe(false);
  expect(large.evidence.value).toHaveLength(16_384);
});

it("recovers a directly delivered original chart for its own user's follow-up", () => {
  const session = view(["create_price_chart"]);
  function prior(principalId: string) {
    const principal = {
      principalId,
      principalType: "user" as const,
      authenticator: "authjs",
      attributes: { workspaceId: principalId },
    };
    return previousChartMessages(
      dynamicContextFor({
        view: session,
        auth: { current: principal, initiator: principal },
        channel: { kind: "channel:eve", metadata: {} },
      })
    );
  }
  expect(prior("alice")).toEqual([{ id, caption: chart.text }]);
  expect(prior("bob")).toEqual([]);
});
