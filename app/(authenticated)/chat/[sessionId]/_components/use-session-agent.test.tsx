import type * as SessionHistory from "../_lib/session-history";
import type { EffectCallback } from "react";
import type * as ReactModule from "react";
import type * as EveClient from "eve/client";
import type { Fact } from "eve/events";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { useSessionAgent } from "./use-session-agent";

const fixture = vi.hoisted(() => {
  const effects: EffectCallback[] = [];
  return {
    effects,
    send: vi.fn<EveClient.ClientSession["send"]>(),
    stream: vi.fn<EveClient.ClientSession["stream"]>(),
  };
});
vi.mock("react", async (load) => ({
  ...(await load<typeof ReactModule>()),
  useEffect: (effect: EffectCallback) => {
    fixture.effects.push(effect);
  },
}));
vi.mock("eve/client", async (load) => ({
  ...(await load<typeof EveClient>()),
  Client: class {
    sessions = {
      attach: () => ({ send: fixture.send, stream: fixture.stream }),
    };
  },
}));
vi.mock("../_lib/session-history", async (load) => ({
  ...(await load<typeof SessionHistory>()),
  readLatestSessionHistory: async () => ({
    childOpenings: [],
    endIndex: 0,
    events: [],
    startIndex: 0,
  }),
}));

beforeEach(() => {
  fixture.effects.length = 0;
  fixture.send.mockReset();
  fixture.stream.mockReset().mockImplementation(async function* () {
    yield* [];
  });
});

async function mountSession() {
  const capture = vi.fn<(agent: ReturnType<typeof useSessionAgent>) => void>();
  function Probe() {
    capture(useSessionAgent("draft-test-session"));
    return null;
  }
  renderToStaticMarkup(<Probe />);
  for (const effect of fixture.effects) effect();
  const agent = capture.mock.lastCall?.[0];
  if (!agent) throw new Error("Expected a mounted session");
  await agent.resume();
  fixture.stream.mockClear();
  return agent;
}

type AcceptedDelivery = Awaited<ReturnType<EveClient.ClientSession["send"]>>;

function accepted(deliveryId: string): AcceptedDelivery {
  return {
    sessionId: "draft-test-session",
    deliveryId,
    stream: fixture.stream,
    result: vi.fn<AcceptedDelivery["result"]>(),
  };
}

it("rejects an unaccepted POST, but resolves at its receipt even if the reply stream later fails", async () => {
  const agent = await mountSession();

  fixture.send.mockRejectedValueOnce(new Error("POST failed"));
  await expect(agent.send("첫 시도")).rejects.toThrow("POST failed");

  const tail = Promise.withResolvers<never>();
  fixture.send.mockResolvedValueOnce(accepted("accepted-delivery"));
  fixture.stream.mockImplementationOnce(async function* () {
    yield await tail.promise;
  });
  const admission = agent.send("수동 재전송");
  await expect(admission).resolves.toBeUndefined();
  tail.reject(new Error("reply stream disconnected"));
  fixture.send.mockRejectedValueOnce(new Error("different POST"));
  await expect(agent.send("다음 질문")).rejects.toThrow("different POST");
  await expect(admission).resolves.toBeUndefined();
  expect(fixture.send).toHaveBeenCalledTimes(3);
});

it("admits later messages during an open response and reads their shared turn once", async () => {
  const agent = await mountSession();
  fixture.send
    .mockResolvedValueOnce(accepted("a"))
    .mockResolvedValueOnce(accepted("b"))
    .mockResolvedValueOnce(accepted("c"));

  const releaseFirstTurn = Promise.withResolvers<undefined>();
  const firstTurnReading = Promise.withResolvers<undefined>();
  const streamClosed = Promise.withResolvers<undefined>();
  const readPastLastTurn = vi.fn<() => void>();
  const firstFacts: Fact[] = [
    { type: "delivery.admitted", data: { deliveryId: "a" } },
    {
      type: "turn.started",
      data: { cause: { deliveryId: "a" }, follows: null, turnId: "turn-a" },
    },
  ];
  const laterFacts: Fact[] = [
    { type: "delivery.admitted", data: { deliveryId: "b" } },
    { type: "delivery.admitted", data: { deliveryId: "c" } },
    {
      type: "delivery.consumed",
      data: { deliveryId: "b", turnId: "turn-a", parts: [] },
    },
    {
      type: "delivery.consumed",
      data: { deliveryId: "c", turnId: "turn-a", parts: [] },
    },
    {
      type: "delivery.settled",
      data: { deliveryId: "a", turnId: "turn-a", outcome: "handled" },
    },
    {
      type: "delivery.settled",
      data: { deliveryId: "b", turnId: "turn-a", outcome: "handled" },
    },
    {
      type: "delivery.settled",
      data: { deliveryId: "c", turnId: "turn-a", outcome: "handled" },
    },
    {
      type: "turn.settled",
      data: { turnId: "turn-a", outcome: "completed", reply: [] },
    },
  ];
  const events = [...firstFacts, ...laterFacts].map((fact, line) =>
    Object.assign({}, fact, {
      meta: {
        at: "2026-12-02T00:00:00.000Z",
        position: { line, index: 0 },
        endOfLine: true,
      },
    })
  );
  fixture.stream.mockImplementationOnce(async function* () {
    try {
      yield* events.slice(0, firstFacts.length);
      firstTurnReading.resolve(undefined);
      await releaseFirstTurn.promise;
      yield* events.slice(firstFacts.length);
      readPastLastTurn();
    } finally {
      streamClosed.resolve(undefined);
    }
  });

  try {
    await agent.send("A");
    await firstTurnReading.promise;
    await Promise.all([agent.send("B"), agent.send("C")]);
    expect(fixture.send.mock.calls).toEqual([
      ["A", undefined],
      ["B", undefined],
      ["C", undefined],
    ]);
    expect(fixture.stream).toHaveBeenCalledTimes(1);
  } finally {
    releaseFirstTurn.resolve(undefined);
  }
  await streamClosed.promise;
  await agent.resume();
  expect(readPastLastTurn).not.toHaveBeenCalled();
  // The only additional read is resume's bounded catch-up.
  expect(fixture.stream.mock.calls.map(([options]) => options?.follow)).toEqual(
    [undefined, false]
  );
});
