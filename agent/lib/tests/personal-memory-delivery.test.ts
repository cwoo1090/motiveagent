import type { CallSettled, Fact } from "eve/events";
import type { sessions } from "eve/server";
import { beforeEach, expect, it, vi } from "vitest";
import { processPersonalMemoryCapture } from "@agent/lib/process-personal-memory";
import { captureAfterWebChatDelivery } from "@agent/lib/personal-memory-delivery";
import {
  capturePersonalNoteTurn,
  readPersonalNoteTurnView,
} from "@agent/lib/personal-note-evidence";
import { enqueuePersonalMemoryCapture } from "@db/services/personal-memory-captures";
import { registerFilingMemoryScope } from "@db/services/filing-reviews";
import { registerPersonalReviewScope } from "@db/services/personal-reviews";
import { captureWebChatDelivery } from "@agent/lib/webchat-delivery-context";
import { enrollPersonalDream } from "@db/services/personal-dreams";
import { isSessionOwned } from "@db/services/sessions";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { viewOf } from "@tests/helpers/session-view";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("@agent/lib/process-personal-memory", () => ({
  processPersonalMemoryCapture: vi.fn<typeof processPersonalMemoryCapture>(),
}));
vi.mock("@agent/lib/personal-note-evidence", () => ({
  capturePersonalNoteTurn: vi.fn<typeof capturePersonalNoteTurn>(),
  readPersonalNoteTurnView: vi.fn<typeof readPersonalNoteTurnView>(),
}));
vi.mock("@db/services/personal-memory-captures", () => ({
  enqueuePersonalMemoryCapture: vi.fn<typeof enqueuePersonalMemoryCapture>(),
}));
vi.mock("@db/services/sessions", () => ({
  isSessionOwned: vi.fn<typeof isSessionOwned>(),
}));
const pilot = vi.hoisted(() => ({
  MOTIVE_DART_RESEARCH: "0",
  MOTIVE_PROACTIVE_REVIEW: "0",
  MOTIVE_MEMORY_DREAMING: "1",
}));
vi.mock("@shared/environment", () => ({ env: pilot }));
vi.mock("@db/services/filing-reviews", () => ({
  registerFilingMemoryScope: vi.fn<typeof registerFilingMemoryScope>(),
}));
vi.mock("@db/services/personal-reviews", () => ({
  registerPersonalReviewScope: vi.fn<typeof registerPersonalReviewScope>(),
}));
vi.mock("@agent/lib/webchat-delivery-context", () => ({
  captureWebChatDelivery: vi.fn<typeof captureWebChatDelivery>(),
}));
vi.mock("@db/services/personal-dreams", () => ({
  enrollPersonalDream: vi.fn<typeof enrollPersonalDream>(),
}));
const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));

const owner = accessScopeForUser("better-auth:web");
const principal = {
  authenticator: "authjs",
  principalType: "user",
  principalId: owner.userId,
  attributes: { workspaceId: owner.workspaceId },
} as const;
const context = toolContextFor({
  auth: { current: principal, initiator: principal },
});
const turnId = context.session.turn.id;
const captureContext = {
  ...context,
  memory: {
    slot: "notes",
    scope: {
      key: "notes-key",
      namespace: "notes",
      value: [owner.workspaceId, owner.userId],
    },
  },
  operationId: "operation",
  turn: { ...context.session.turn, input: [] },
};

function submit(
  name: string,
  output: CallSettled["data"]["output"],
  outcome: "completed" | "cancelled" = "completed",
  withheldTail = 0,
  modelSettled = false
) {
  const runId = "r";
  const callId = "c";
  vi.mocked(readPersonalNoteTurnView).mockResolvedValue(
    viewOf(
      (
        [
          [
            {
              type: "turn.started",
              data: { turnId, cause: { deliveryId: "d" }, follows: null },
            },
          ],
          [{ type: "model.requested", data: { runId, owner: { turnId } } }],
          [
            {
              type: "call.requested",
              scope: { turnId, runId },
              data: {
                callId,
                owner: { runId },
                capability: { kind: "tool", name },
                input: { text: "Some text." },
              },
            },
          ],
          [
            {
              type: "call.started",
              scope: { turnId, runId },
              data: { callId },
            },
          ],
          [
            {
              type: "call.settled",
              scope: { turnId, runId },
              data: { callId, outcome: "completed", output },
            },
          ],
          ...(modelSettled
            ? [
                [
                  {
                    type: "model.settled",
                    data: {
                      runId,
                      outcome: "completed",
                      finishReason: "tool-calls",
                    },
                  },
                ] satisfies Fact[],
              ]
            : []),
          [
            {
              type: "turn.settled",
              scope: { turnId },
              data: { turnId, outcome },
            },
          ],
        ] satisfies Fact[][]
      ).slice(0, withheldTail ? -withheldTail : undefined)
    )
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(processPersonalMemoryCapture).mockResolvedValue(undefined);
  pilot.MOTIVE_DART_RESEARCH = "0";
  pilot.MOTIVE_PROACTIVE_REVIEW = "0";
  pilot.MOTIVE_MEMORY_DREAMING = "1";
  vi.mocked(enrollPersonalDream).mockResolvedValue(undefined);
  vi.mocked(registerFilingMemoryScope).mockResolvedValue(undefined);
  vi.mocked(isSessionOwned).mockResolvedValue(true);
  vi.mocked(capturePersonalNoteTurn).mockReturnValue({
    suppress: false,
    sources: [
      {
        kind: "user_message",
        sessionId: context.session.id,
        sourceId: "message:d",
        observedAt: "2026-11-30T08:05:00Z",
        text: "I compare margins.",
      },
    ],
  });
});

it("leaves a completed Telegram turn to its delivery capture", async () => {
  submit("send_message", { kind: "message", purpose: "final", text: "Done." });
  const telegram = accessScopeForUser("telegram:1001");
  const caller = {
    ...principal,
    authenticator: "telegram-pilot",
    principalId: telegram.userId,
    attributes: {
      conversationChannel: "telegram",
      workspaceId: telegram.workspaceId,
    },
  };
  await captureAfterWebChatDelivery({
    ...captureContext,
    session: {
      ...captureContext.session,
      auth: { current: caller, initiator: caller },
    },
    memory: {
      ...captureContext.memory,
      scope: {
        ...captureContext.memory.scope,
        value: [telegram.workspaceId, telegram.userId],
      },
    },
  });
  expect(readPersonalNoteTurnView).not.toHaveBeenCalled();
  expect(enrollPersonalDream).not.toHaveBeenCalled();
  expect(enqueuePersonalMemoryCapture).not.toHaveBeenCalled();
});

it("retains the verified delivered-price turn even without a send_message call", async () => {
  submit(
    "get_market_quote",
    {
      status: "available",
      webChatPriceReply: "NVDA · Latest quote · **121.25 USD**",
    },
    "completed",
    0,
    true
  );
  await captureAfterWebChatDelivery(captureContext);
  expect(isSessionOwned).toHaveBeenCalledOnce();
  expect(enqueuePersonalMemoryCapture).toHaveBeenCalledOnce();
});
it("registers only the current authenticated scope after a visible eligible turn in an enabled pilot", async () => {
  submit("send_message", { kind: "message", purpose: "final", text: "Done." });
  await captureAfterWebChatDelivery(captureContext);
  expect(registerFilingMemoryScope).not.toHaveBeenCalled();
  pilot.MOTIVE_DART_RESEARCH = "1";
  vi.mocked(capturePersonalNoteTurn).mockReturnValueOnce({
    suppress: true,
    observedAt: "2026-11-30T08:05:00Z",
  });
  await captureAfterWebChatDelivery(captureContext);
  expect(registerFilingMemoryScope).not.toHaveBeenCalled();
  await captureAfterWebChatDelivery(captureContext);
  expect(registerFilingMemoryScope).toHaveBeenCalledWith(
    "notes",
    owner,
    "notes-key",
    context.session.id
  );
});

it("enrolls an owned chat and captures its delivered answer with only periodic reviews enabled", async () => {
  pilot.MOTIVE_PROACTIVE_REVIEW = "1";
  pilot.MOTIVE_MEMORY_DREAMING = "0";
  submit("send_message", { kind: "message", purpose: "final", text: "Done." });
  await captureAfterWebChatDelivery(captureContext);
  expect(registerPersonalReviewScope).toHaveBeenCalledWith(
    "notes",
    owner,
    "notes-key",
    context.session.id
  );
  expect(captureWebChatDelivery).toHaveBeenCalledOnce();
  expect(registerFilingMemoryScope).not.toHaveBeenCalled();
  expect(enrollPersonalDream).not.toHaveBeenCalled();

  vi.mocked(registerPersonalReviewScope).mockClear();
  vi.mocked(capturePersonalNoteTurn).mockReturnValueOnce({
    suppress: true,
    observedAt: "2026-11-30T08:05:00Z",
  });
  await captureAfterWebChatDelivery(captureContext);
  expect(registerPersonalReviewScope).not.toHaveBeenCalled();
  expect(processPersonalMemoryCapture).toHaveBeenCalledTimes(1);
});

it("preserves a server-resolved finding target for one genuine user's deferred clarification", async () => {
  submit("send_message", {
    kind: "message",
    purpose: "final",
    text: "Got it.",
  });
  const findingReply = {
    findingId: "11111111-1111-4111-8111-111111111111",
    noteId: "22222222-2222-4222-8222-222222222222",
    noteRevision: 4,
  };
  const current = {
    ...principal,
    attributes: {
      ...principal.attributes,
      webChatFindingId: findingReply.findingId,
      webChatFindingNoteId: findingReply.noteId,
      webChatFindingNoteRevision: "4",
      webChatFindingScopeKey: "notes-key",
    },
  };
  const turn = {
    ...captureContext,
    session: {
      ...captureContext.session,
      auth: { current, initiator: current },
    },
  };
  await captureAfterWebChatDelivery(turn);
  expect(enqueuePersonalMemoryCapture).toHaveBeenCalledWith(
    owner,
    "notes-key",
    expect.objectContaining({
      sources: [
        expect.objectContaining({ kind: "user_message", findingReply }),
      ],
    })
  );
  vi.mocked(enqueuePersonalMemoryCapture).mockClear();
  const foreign = {
    ...current,
    attributes: {
      ...current.attributes,
      webChatFindingScopeKey: "different-scope",
    },
  };
  await captureAfterWebChatDelivery({
    ...turn,
    session: {
      ...turn.session,
      auth: { current: foreign, initiator: foreign },
    },
  });
  expect(enqueuePersonalMemoryCapture).not.toHaveBeenCalled();
});

it("does not enroll a suppressed turn or a disabled dreaming deployment, and capture survives enrollment failure", async () => {
  submit("send_message", { kind: "message", purpose: "final", text: "Done." });
  vi.mocked(capturePersonalNoteTurn).mockReturnValueOnce({
    suppress: true,
    observedAt: "2026-11-30T08:05:00Z",
  });
  await captureAfterWebChatDelivery(captureContext);
  expect(enrollPersonalDream).not.toHaveBeenCalled();
  pilot.MOTIVE_MEMORY_DREAMING = "0";
  await captureAfterWebChatDelivery(captureContext);
  expect(enrollPersonalDream).not.toHaveBeenCalled();

  pilot.MOTIVE_MEMORY_DREAMING = "1";
  vi.mocked(enrollPersonalDream).mockRejectedValueOnce(
    new Error("temporary store outage")
  );
  const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    vi.mocked(enqueuePersonalMemoryCapture).mockClear();
    await captureAfterWebChatDelivery(captureContext);
    expect(enqueuePersonalMemoryCapture).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
  }
});

it("enqueues after a committed final or accepted research handoff", async () => {
  submit("send_message", {
    kind: "message",
    purpose: "final",
    text: "Result.",
  });
  await captureAfterWebChatDelivery(captureContext);
  expect(enrollPersonalDream).toHaveBeenCalledWith(
    "notes",
    owner,
    "notes-key",
    context.session.id
  );
  expect(enqueuePersonalMemoryCapture).toHaveBeenCalledWith(
    owner,
    "notes-key",
    expect.objectContaining({
      sessionId: context.session.id,
      turnId,
      turnSequence: 0,
    })
  );
  vi.mocked(enqueuePersonalMemoryCapture).mockClear();
  submit("start-chat-task", { taskId: "task-1", status: "running" });
  await captureAfterWebChatDelivery(captureContext);
  expect(enqueuePersonalMemoryCapture).toHaveBeenCalledTimes(1);
});

it("skips progress-only, failed handoffs, cancelled turns, and foreign sessions", async () => {
  submit("send_message", {
    kind: "message",
    purpose: "progress",
    text: "Looking…",
  });
  await captureAfterWebChatDelivery(captureContext);
  submit("start-chat-tasks", {
    tasks: [{ taskId: null, title: "Company", status: "failed" }],
  });
  await captureAfterWebChatDelivery(captureContext);
  submit(
    "send_message",
    { kind: "message", purpose: "final", text: "Result." },
    "cancelled"
  );
  await captureAfterWebChatDelivery(captureContext);
  vi.mocked(readPersonalNoteTurnView).mockClear();
  vi.mocked(isSessionOwned).mockResolvedValue(false);
  await captureAfterWebChatDelivery(captureContext);
  expect(readPersonalNoteTurnView).not.toHaveBeenCalled();
  expect(capturePersonalNoteTurn).not.toHaveBeenCalled();
  expect(enqueuePersonalMemoryCapture).not.toHaveBeenCalled();
  expect(processPersonalMemoryCapture).not.toHaveBeenCalled();
});

it("accepts a delivered final before the mirrored terminal and follows only if the delivery itself is still missing", async () => {
  const final = { kind: "message", purpose: "final", text: "Result." };
  submit("send_message", final, "completed", 1);
  await captureAfterWebChatDelivery(captureContext);
  expect(enqueuePersonalMemoryCapture).toHaveBeenCalledTimes(1);
  expect(attach).not.toHaveBeenCalled();

  submit("send_message", final, "completed", 2);
  attach.mockImplementation((id) => ({
    id,
    async *stream(options) {
      expect(options).toMatchObject({ startIndex: 4, follow: true });
      yield {
        type: "call.settled",
        scope: { turnId, runId: "r" },
        data: { callId: "c", outcome: "completed", output: final },
        meta: {
          at: "2026-11-30T08:05:00Z",
          endOfLine: true,
          position: { line: 4, index: 0 },
        },
      };
    },
  }));
  await captureAfterWebChatDelivery(captureContext);
  expect(enqueuePersonalMemoryCapture).toHaveBeenCalledTimes(2);
});

it("awaits processing its exact durable capture after enqueue completes", async () => {
  submit("send_message", { kind: "message", purpose: "final", text: "Done." });
  const queued =
    Promise.withResolvers<
      Awaited<ReturnType<typeof enqueuePersonalMemoryCapture>>
    >();
  const processed = Promise.withResolvers<undefined>();
  vi.mocked(enqueuePersonalMemoryCapture).mockReturnValue(queued.promise);
  vi.mocked(processPersonalMemoryCapture).mockReturnValue(processed.promise);
  const complete = vi.fn<() => void>();
  const pending = captureAfterWebChatDelivery(captureContext).then(complete);
  await vi.waitFor(() => {
    expect(enqueuePersonalMemoryCapture).toHaveBeenCalledOnce();
  });
  expect(processPersonalMemoryCapture).not.toHaveBeenCalled();
  queued.resolve(undefined);
  await vi.waitFor(() => {
    expect(processPersonalMemoryCapture).toHaveBeenCalledWith({
      scope: owner,
      scopeKey: "notes-key",
      sessionId: context.session.id,
      turnId,
    });
  });
  expect(complete).not.toHaveBeenCalled();
  processed.resolve(undefined);
  await pending;
  expect(complete).toHaveBeenCalledOnce();
});

it("preserves a delivered answer and its queued evidence if immediate claiming is unavailable", async () => {
  submit("send_message", { kind: "message", purpose: "final", text: "Done." });
  vi.mocked(processPersonalMemoryCapture).mockRejectedValueOnce(
    new Error("store offline")
  );
  const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await expect(
      captureAfterWebChatDelivery(captureContext)
    ).resolves.toBeUndefined();
    expect(enqueuePersonalMemoryCapture).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      "[personal-memory] immediate capture unavailable"
    );
  } finally {
    log.mockRestore();
  }
});
