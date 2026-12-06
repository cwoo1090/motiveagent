import { beforeEach, describe, expect, it, vi } from "vitest";
import { gateway } from "ai";
import type * as Environment from "@shared/environment";
import * as BrowserTraces from "@db/services/browser-traces";
import * as Chats from "@db/services/chats";
import * as Findings from "@db/services/chat-findings";
import * as Pilot from "@db/services/webchat-pilot";
import { runtimePersonalNoteNamespace } from "@shared/personal-memory/namespace";
import type { AccessScope } from "@shared/identity/access-scope";
import { appRouter } from "./router";
import { openRouterHydrogen } from "@shared/chat/models";

const catalogSettings = vi.hoisted(() => ({ openRouterKey: "" }));
vi.mock("@shared/environment", async (importOriginal) => {
  const actual = await importOriginal<typeof Environment>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get OPENROUTER_API_KEY() {
        return catalogSettings.openRouterKey || undefined;
      },
    },
  };
});

const listBrowserTracesMock = vi.spyOn(BrowserTraces, "listBrowserTraces");
const saveChatMock = vi.spyOn(Chats, "saveChat");

const scope = {
  userId: "user-1",
  workspaceId: "workspace-1",
} satisfies AccessScope;

describe("appRouter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("binds the WebChat opt-in to the authenticated member and server namespace", async () => {
    const read = vi
      .spyOn(Pilot, "readWebChatPilot")
      .mockResolvedValue({ available: true, enabled: false });
    const write = vi
      .spyOn(Pilot, "setWebChatPilot")
      .mockResolvedValue({ available: true, enabled: true });
    const caller = appRouter.createCaller({
      origin: "https://example.com",
      scope,
    });
    await caller.settings.webChatPilot();
    expect(read).toHaveBeenCalledWith(runtimePersonalNoteNamespace(), scope);
    await expect(
      caller.settings.setWebChatPilot({ enabled: true })
    ).resolves.toEqual({ available: true, enabled: true });
    const untrustedInput = { enabled: false, userId: "another-member" };
    await expect(
      caller.settings.setWebChatPilot(untrustedInput)
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(write).toHaveBeenCalledExactlyOnceWith(
      runtimePersonalNoteNamespace(),
      scope,
      true
    );
    write.mockResolvedValueOnce({ available: false, enabled: false });
    await expect(
      caller.settings.setWebChatPilot({ enabled: true })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("opens findings for just the routed session in the authenticated workspace and current deployment", async () => {
    const list = vi.spyOn(Findings, "listChatFindings").mockResolvedValue([]);
    const caller = appRouter.createCaller({
      origin: "https://example.com",
      scope,
    });
    await expect(
      caller.chats.findings({ sessionId: "the-original-webchat" })
    ).resolves.toEqual([]);
    expect(list).toHaveBeenCalledWith(
      runtimePersonalNoteNamespace(),
      scope,
      "the-original-webchat"
    );
    await expect(caller.chats.findings({ sessionId: "" })).rejects.toThrow(
      "Too small"
    );
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("passes the authenticated scope and cursor to the trace history", async () => {
    listBrowserTracesMock.mockResolvedValue({ nextCursor: null, traces: [] });

    await appRouter
      .createCaller({ origin: "https://example.com", scope })
      .traces.list({ cursor: "next-page" });

    expect(listBrowserTracesMock).toHaveBeenCalledWith(scope, "next-page");
  });

  it("rejects invalid chat writes before persistence", async () => {
    await expect(
      appRouter
        .createCaller({ origin: "https://example.com", scope })
        .chats.save({ sessionId: "" })
    ).rejects.toThrow("Too small");
    expect(saveChatMock).not.toHaveBeenCalled();
  });

  it("lists the directly configured model when the gateway catalog is unavailable", async () => {
    catalogSettings.openRouterKey = "test-only";
    vi.spyOn(gateway, "getAvailableModels").mockRejectedValueOnce(
      new Error("Gateway unavailable")
    );
    const models = await appRouter
      .createCaller({ origin: "https://example.com", scope })
      .models.list();
    expect(models.map((model) => model.id)).toEqual([openRouterHydrogen.id]);
  });

  it("reports the catalog error when no direct model is configured", async () => {
    catalogSettings.openRouterKey = "";
    vi.spyOn(gateway, "getAvailableModels").mockRejectedValueOnce(
      new Error("Gateway unavailable")
    );
    await expect(
      appRouter
        .createCaller({ origin: "https://example.com", scope })
        .models.list()
    ).rejects.toThrow("Gateway unavailable");
  });
});
