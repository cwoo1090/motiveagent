import type { CallObservation, Fact, JsonValue } from "eve/events";
import type * as EveTools from "eve/tools";
import type * as Environment from "@shared/environment";
import { expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import filingTools from "@agent/tools/filings";
import { previousTurnReadFiling } from "./recent-read";
import { viewOf } from "@tests/helpers/session-view";

vi.mock("eve/tools", async (load) =>
  withEvaluableDynamic(await load<typeof EveTools>())
);
vi.mock("@shared/environment", async (load) => {
  const original = await load<typeof Environment>();
  return {
    ...original,
    env: { ...original.env, DART_API_KEY: "configured-for-test" },
  };
});

const owner = "investor";
const receiptId = "20261130000213";
const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
const document = {
  receiptId,
  url,
  documentUrl: url,
  retrievedAt: "2026-12-01T00:00:00Z",
  source: "opendart",
  passages: ["제79기 3분기 | 3개월 | 누적"],
  truncated: true,
};
const page = {
  status: "ok",
  page: 1,
  totalPages: 1,
  totalCount: 1,
  nextPage: null,
  items: [{ receiptId, url }],
  document,
};

function enter(
  id: string,
  principalId = owner,
  channel = "channel:eve"
): Fact[] {
  return [
    {
      type: "delivery.admitted",
      data: {
        deliveryId: id,
        source: { channel },
        principal: { type: "user", id: principalId },
      },
    },
    {
      type: "turn.started",
      data: { turnId: id, cause: { deliveryId: id }, follows: null },
    },
    {
      type: "delivery.consumed",
      scope: { turnId: id },
      data: {
        turnId: id,
        deliveryId: id,
        parts: [{ kind: "text", text: "How does that change the outlook?" }],
      },
    },
  ];
}

function result(
  name: string,
  input: JsonValue,
  output: JsonValue,
  status: CallObservation["outcome"] = "completed",
  suffix = ""
): Fact[] {
  const turnId = "a",
    runId = `r${suffix}`,
    callId = `c${suffix}`;
  const scope = { turnId, runId };
  return [
    { type: "model.requested", data: { runId, owner: { turnId } } },
    {
      type: "call.requested",
      scope,
      data: {
        callId,
        owner: { runId },
        capability: { kind: "tool", name },
        input,
      },
    },
    { type: "call.started", scope, data: { callId } },
    { type: "call.settled", scope, data: { callId, outcome: status, output } },
  ];
}
const completed: Fact = {
  type: "turn.settled",
  data: { turnId: "a", outcome: "completed" },
};
function showsRead(
  tool: Fact[],
  caller = owner,
  prior = enter("a"),
  settle = completed
) {
  return previousTurnReadFiling(
    viewOf([prior, tool, [settle], enter("b", caller)]),
    "b",
    caller
  );
}

it("keeps the reader available after a verifiable source read by the same WebChat user", () => {
  expect(showsRead(result("read_filing", { receiptId }, document))).toBe(true);
  expect(showsRead(result("search_filings", { readFocus: "실적" }, page))).toBe(
    true
  );
});

it("offers only the reader directly on a follow-up with no filing keyword", async () => {
  const principal = {
    principalType: "user",
    principalId: owner,
    authenticator: "authjs",
    attributes: {},
  };
  const view = viewOf([
    enter("a"),
    result("search_filings", { readFocus: "실적" }, page),
    [completed],
    enter("b"),
  ]);
  const context = dynamicContextFor({
    auth: { current: principal, initiator: principal },
    view,
  });
  const tools = await evaluateDynamic(filingTools, {
    ...context,
    turn: {
      id: "b",
      status: "running",
      input: [
        { kind: "text", text: "What's the basis for the second number?" },
      ],
    },
  });
  expect(dynamicTool(tools, "read_filing").deferred).not.toBe(true);
  expect(dynamicTool(tools, "search_filings").deferred).toBe(true);
});

it("retains one turn of reader access only in the same Telegram owner's private conversation", () => {
  const investor = "telegram:789";
  const view = viewOf([
    enter("a", investor, "channel:telegram"),
    result("read_filing", { receiptId }, document),
    [completed],
    enter("b", investor, "channel:telegram"),
  ]);
  expect(previousTurnReadFiling(view, "b", investor)).toBe(true);
  expect(previousTurnReadFiling(view, "b", "telegram:333")).toBe(false);
  expect(previousTurnReadFiling(view, "b", owner)).toBe(false);
});

it("ignores a search listing, mismatched receipt, failed tool, interrupted turn and other users or channels", () => {
  const read = result("read_filing", { receiptId }, document);
  expect(showsRead(result("search_filings", {}, page))).toBe(false);
  expect(
    showsRead(result("read_filing", { receiptId: "20261130000214" }, document))
  ).toBe(false);
  expect(
    showsRead(result("read_filing", { receiptId }, document, "failed"))
  ).toBe(false);
  expect(
    showsRead(read, owner, enter("a"), {
      type: "turn.settled",
      data: { turnId: "a", outcome: "cancelled" },
    })
  ).toBe(false);
  expect(showsRead(read, "a-different-user")).toBe(false);
  expect(showsRead(read, owner, enter("a", owner, "channel:chat-task"))).toBe(
    false
  );
});

it("expires on a topic change without a new filing read and never selects a receipt when several were read", () => {
  const read = result("read_filing", { receiptId }, document);
  const otherReceipt = "20261130000216",
    otherUrl = url.replace(receiptId, otherReceipt);
  const otherRead = result(
    "read_filing",
    { receiptId: otherReceipt },
    {
      ...document,
      receiptId: otherReceipt,
      url: otherUrl,
      documentUrl: otherUrl,
    },
    "completed",
    "2"
  );
  expect(showsRead([...read, ...otherRead])).toBe(true);
  const noNewRead = viewOf([
    enter("a"),
    read,
    [completed],
    enter("b"),
    [{ type: "turn.settled", data: { turnId: "b", outcome: "completed" } }],
    enter("c"),
  ]);
  expect(previousTurnReadFiling(noNewRead, "c", owner)).toBe(false);
});
