import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryConsumed, TurnSettled } from "eve/events";
import type { HookContext } from "eve/hooks";
import type {
  recordSessionUsage,
  recordOwnedChatActivity,
} from "@db/services/chats";
import type { ensureScope } from "@db/services/scope";
import type { claimSession } from "@db/services/sessions";
import sessionOwner from "@agent/hooks/session-owner";
import { hookContextFor } from "@tests/helpers/hook-context";

const mocks = vi.hoisted(() => ({
  claimSession: vi.fn<typeof claimSession>(),
  recordOwnedChatActivity: vi.fn<typeof recordOwnedChatActivity>(),
  ensureScope: vi.fn<typeof ensureScope>(),
  recordSessionUsage: vi.fn<typeof recordSessionUsage>(),
}));

vi.mock("@db/services/chats", () => ({
  recordOwnedChatActivity: mocks.recordOwnedChatActivity,
  recordSessionUsage: mocks.recordSessionUsage,
}));
vi.mock("@db/services/scope", () => ({ ensureScope: mocks.ensureScope }));
vi.mock("@db/services/sessions", () => ({
  claimSession: mocks.claimSession,
}));

const scope = { userId: "user-1", workspaceId: "workspace-1" };
const auth: HookContext["session"]["auth"] = {
  current: null,
  initiator: {
    attributes: { workspaceId: scope.workspaceId },
    authenticator: "test",
    principalId: scope.userId,
    principalType: "user",
  },
};
const consumed: DeliveryConsumed = {
  data: {
    deliveryId: "delivery-1",
    parts: [{ kind: "text", text: "hello" }],
    turnId: "turn-1",
  },
  scope: { turnId: "turn-1" },
  type: "delivery.consumed",
};

function contextFor(kind: HookContext["channel"]["kind"]) {
  return hookContextFor({
    auth,
    channel: { kind, metadata: {} },
    sessionId: "session-1",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claimSession.mockResolvedValue();
  mocks.recordOwnedChatActivity.mockResolvedValue(true);
  mocks.ensureScope.mockResolvedValue();
});

describe("session ownership hook", () => {
  it("meters a settled WebChat when no browser is connected", async () => {
    const event: TurnSettled = {
      type: "turn.settled",
      data: { turnId: "t", outcome: "completed", reply: [] },
    };
    const ctx = contextFor("channel:eve");
    await sessionOwner.events["turn.settled"]?.(event, ctx);
    expect(mocks.recordSessionUsage).toHaveBeenCalledWith(
      scope,
      "session-1",
      "channel:eve",
      {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: null,
      }
    );
    mocks.recordSessionUsage.mockRejectedValueOnce(new Error("unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        sessionOwner.events["turn.settled"]?.(event, ctx)
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["channel:eve", "channel:telegram", "channel:chat-task"] as const)(
    "indexes an owned session on %s without provisioning the same owner again",
    async (kind) => {
      await sessionOwner.events["delivery.consumed"]?.(
        consumed,
        contextFor(kind)
      );
      expect(mocks.recordOwnedChatActivity).toHaveBeenCalledExactlyOnceWith(
        scope,
        "session-1",
        kind
      );
      expect(mocks.ensureScope).not.toHaveBeenCalled();
      expect(mocks.claimSession).not.toHaveBeenCalled();
    }
  );

  it("repairs a missing claim before retrying the scoped write", async () => {
    mocks.recordOwnedChatActivity.mockResolvedValueOnce(false);
    await sessionOwner.events["delivery.consumed"]?.(
      consumed,
      contextFor("channel:linq")
    );
    expect(mocks.ensureScope).toHaveBeenCalledWith(scope);
    expect(mocks.claimSession).toHaveBeenCalledWith(scope, "session-1");
    expect(mocks.recordOwnedChatActivity.mock.calls).toEqual([
      [scope, "session-1", "channel:linq"],
      [scope, "session-1", "channel:linq"],
    ]);
    expect(mocks.claimSession.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.recordOwnedChatActivity.mock.invocationCallOrder[1] ?? 0
    );
  });
});
