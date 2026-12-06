import type { Fact, JsonValue } from "eve/events";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { viewOf } from "@tests/helpers/session-view";
import { ChatConversation } from ".";

const turnId = "turn-1";
const runId = "run-1";
const quote = {
  status: "available",
  symbol: "AMD",
  unit: "USD",
  price: "423.00",
  asOf: "2026-11-27T16:59:49-05:00",
};

function settledCall(
  name: string,
  input: JsonValue,
  output: JsonValue
): Fact[] {
  const scope = { turnId, runId };
  return [
    {
      type: "call.requested",
      scope,
      data: {
        callId: name,
        owner: { runId },
        capability: { kind: "tool", name },
        input,
      },
    },
    {
      type: "call.settled",
      scope,
      data: { callId: name, outcome: "completed", output },
    },
  ];
}

function renderQuote(
  output: JsonValue = quote,
  showWhileWorking = true,
  later: Fact[] = []
) {
  const facts: Fact[] = [
    {
      type: "delivery.admitted",
      data: { deliveryId: "request", source: { channel: "channel:eve" } },
    },
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId: "request" }, follows: null },
    },
    {
      type: "delivery.consumed",
      data: {
        deliveryId: "request",
        turnId,
        parts: [{ kind: "text", text: "Price and earnings?" }],
      },
    },
    { type: "model.requested", data: { runId, owner: { turnId } } },
    ...settledCall("get_market_quote", { showWhileWorking }, output),
    ...later,
  ];
  return renderToStaticMarkup(
    <ChatConversation
      agent={{
        events: [],
        messages: [],
        respond: async () => undefined,
        status: "streaming",
        view: viewOf(facts.map((fact) => [fact])),
      }}
      traceView="imessage"
    />
  );
}

describe("pending market quotes", () => {
  it("shows the received amount, currency and market timestamp before delivery", () => {
    const markup = renderQuote();
    expect(markup).toContain("AMD · 423.00 USD");
    expect(markup).toContain(quote.asOf);
  });

  it("withholds unrequested, unavailable, and untimed prices", () => {
    expect(renderQuote(quote, false)).not.toContain("423.00");
    expect(renderQuote({ ...quote, status: "unavailable" })).not.toContain(
      "423.00"
    );
    expect(renderQuote({ ...quote, asOf: null })).not.toContain("423.00");
  });

  it("removes the preview as soon as a durable answer arrives", () => {
    const final = {
      kind: "message",
      purpose: "final",
      text: "Verified answer",
    };
    expect(
      renderQuote(quote, true, settledCall("send_message", final, final))
    ).not.toContain("423.00");
  });
});
