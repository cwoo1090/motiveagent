import { beforeEach, describe, expect, it, vi } from "vitest";
import * as SessionService from "@db/services/sessions";
import * as BrowserService from "@db/services/browsers";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { requireWorkerScope } from "@agent/subagents/browser-agent/lib/access";
import { requireOwnedBrowserSession } from "@agent/subagents/browser-agent/lib/owned-browser";

const isSessionOwnedMock = vi.spyOn(SessionService, "isSessionOwned");

beforeEach(() => {
  vi.clearAllMocks();
  isSessionOwnedMock.mockResolvedValue(true);
});

describe("worker access", () => {
  it("allows an internal child turn only when its worker and root sessions are owned", async () => {
    const principal = principalFor("better-auth:alice");
    await expect(
      requireWorkerScope({
        session: workerSession({ current: null, initiator: principal }),
      })
    ).resolves.toEqual(accessScopeForUser(principal.principalId));

    expect(isSessionOwnedMock).toHaveBeenCalledTimes(2);
    expect(isSessionOwnedMock).toHaveBeenNthCalledWith(
      1,
      accessScopeForUser(principal.principalId),
      "worker-session"
    );
    expect(isSessionOwnedMock).toHaveBeenNthCalledWith(
      2,
      accessScopeForUser(principal.principalId),
      "root-session"
    );
  });

  it("rejects direct use and unowned worker lineage", async () => {
    const principal = principalFor("better-auth:alice");
    const session = workerSession({ current: principal, initiator: principal });

    await expect(
      requireWorkerScope({ session: { ...session, parent: undefined } })
    ).rejects.toThrow("require a delegated worker");

    isSessionOwnedMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(requireWorkerScope({ session })).rejects.toThrow(
      "does not own this worker session"
    );
  });

  it("requires public-research access and restricts research to its own browser", async () => {
    const principal = principalFor("better-auth:alice", "chat-task-worker");
    const context = {
      session: workerSession({ current: principal, initiator: principal }),
    };
    const scope = accessScopeForUser(principal.principalId);
    await expect(requireWorkerScope(context)).rejects.toThrow(
      "public research browser scope"
    );
    await expect(
      requireWorkerScope(context, { allowPublicResearch: true })
    ).resolves.toEqual(scope);

    const readBrowserSession = vi
      .spyOn(BrowserService, "readBrowserSession")
      .mockResolvedValue({
        createdAt: "2026-08-27T00:00:00.000Z",
        sessionId: "another-browser",
        workerSessionId: "another-worker",
      });
    try {
      await expect(
        requireOwnedBrowserSession(scope, "another-browser", context.session.id)
      ).rejects.toThrow("Browser session not found");
    } finally {
      readBrowserSession.mockRestore();
    }
  });
});

function principalFor(userId: string, authenticator = "test") {
  return {
    attributes: { workspaceId: accessScopeForUser(userId).workspaceId },
    authenticator,
    principalId: userId,
    principalType: "user",
  } as const;
}

function workerSession(auth: {
  current: ReturnType<typeof principalFor> | null;
  initiator: ReturnType<typeof principalFor> | null;
}) {
  return {
    auth,
    id: "worker-session",
    parent: {
      callId: "worker-call",
      rootSessionId: "root-session",
      sessionId: "root-session",
      turn: { id: "root-turn", sequence: 0 },
    },
    turn: { id: "worker-turn", sequence: 0 },
  };
}
