/* oxlint-disable typescript/no-unsafe-type-assertion -- Kernel's page type has private members beyond the AsyncIterable contract consumed by the browser tool. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  createBrowserSession,
  deleteBrowserSession,
  listBrowserSessions,
  withBrowserProfileWriteLock,
} from "@db/services/browsers";
import type { recordBrowserTraceDomains } from "@db/services/browser-traces";
import type { requireWorkerScope } from "@agent/subagents/browser-agent/lib/access";
import type * as WorkerAccessModule from "@agent/subagents/browser-agent/lib/access";
import type { requireOwnedBrowserSession } from "@agent/subagents/browser-agent/lib/owned-browser";
import type * as TraceDomainsModule from "@agent/subagents/browser-agent/lib/trace/domains";
import type { harvestBrowserTraceDomains } from "@agent/subagents/browser-agent/lib/trace/domains";
import { kernel } from "@agent/subagents/browser-agent/lib/kernel";
import { toolContextFor } from "@tests/helpers/tool-context";
import manageBrowsers, {
  kernelProfileNameForWorkspace,
} from "@agent/subagents/browser-agent/tools/manage_browsers";

const serviceMocks = vi.hoisted(() => ({
  createBrowserSession: vi.fn<typeof createBrowserSession>(),
  deleteBrowserSession: vi.fn<typeof deleteBrowserSession>(),
  harvestBrowserTraceDomains: vi.fn<typeof harvestBrowserTraceDomains>(),
  listBrowserSessions: vi.fn<typeof listBrowserSessions>(),
  recordBrowserTraceDomains: vi.fn<typeof recordBrowserTraceDomains>(),
  requireOwnedBrowserSession: vi.fn<typeof requireOwnedBrowserSession>(),
  requireWorkerScope: vi.fn<typeof requireWorkerScope>(),
  withBrowserProfileWriteLock: vi.fn<typeof withBrowserProfileWriteLock>(),
}));

vi.mock("@db/services/browsers", () => ({
  createBrowserSession: serviceMocks.createBrowserSession,
  deleteBrowserSession: serviceMocks.deleteBrowserSession,
  listBrowserSessions: serviceMocks.listBrowserSessions,
  withBrowserProfileWriteLock: serviceMocks.withBrowserProfileWriteLock,
}));
vi.mock("@db/services/browser-traces", () => ({
  recordBrowserTraceDomains: serviceMocks.recordBrowserTraceDomains,
}));
vi.mock(
  "@agent/subagents/browser-agent/lib/access",
  async (importOriginal) => ({
    ...(await importOriginal<typeof WorkerAccessModule>()),
    requireWorkerScope: serviceMocks.requireWorkerScope,
  })
);
vi.mock("@agent/subagents/browser-agent/lib/owned-browser", () => ({
  requireOwnedBrowserSession: serviceMocks.requireOwnedBrowserSession,
}));
vi.mock(
  "@agent/subagents/browser-agent/lib/trace/domains",
  async (importOriginal) => ({
    ...(await importOriginal<typeof TraceDomainsModule>()),
    harvestBrowserTraceDomains: serviceMocks.harvestBrowserTraceDomains,
  })
);

vi.mock("eve/context", () => ({
  defineState: <T>(_name: string, initial: () => T) => {
    let value = initial();
    return {
      get: () => value,
      update: (update: (current: T) => T) => {
        value = update(value);
      },
    };
  },
}));

const mocks = {
  createBrowser: vi.spyOn(kernel.browsers, "create"),
  createBrowserSession: serviceMocks.createBrowserSession,
  deleteBrowser: vi.spyOn(kernel.browsers, "deleteByID"),
  deleteBrowserSession: serviceMocks.deleteBrowserSession,
  harvestBrowserTraceDomains: serviceMocks.harvestBrowserTraceDomains,
  listBrowserSessions: serviceMocks.listBrowserSessions,
  listKernelBrowsers: vi.spyOn(kernel.browsers, "list"),
  playwrightExecute: vi.spyOn(kernel.browsers.playwright, "execute"),
  readBrowserSession: serviceMocks.requireOwnedBrowserSession,
  recordBrowserTraceDomains: serviceMocks.recordBrowserTraceDomains,
  retrieveBrowser: vi.spyOn(kernel.browsers, "retrieve"),
  retrieveProfile: vi.spyOn(kernel.profiles, "retrieve"),
  requireWorkerScope: serviceMocks.requireWorkerScope,
  withBrowserProfileWriteLock: serviceMocks.withBrowserProfileWriteLock,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireWorkerScope.mockResolvedValue({
    userId: "user-1",
    workspaceId: "workspace-1",
  });
  mocks.retrieveProfile.mockResolvedValue({
    created_at: "2026-08-27T00:00:00.000Z",
    id: "profile-1",
    name: "opaque-profile",
  });
  mocks.listKernelBrowsers.mockReturnValue(kernelBrowserPage([]));
  mocks.createBrowser.mockResolvedValue({
    browser_live_view_url: "https://live.kernel.sh/browser/live/browser-1",
    cdp_ws_url: "wss://kernel.test/cdp",
    created_at: "2026-08-27T00:00:00.000Z",
    headless: false,
    memory: "2GiB",
    profile: {
      created_at: "2026-08-27T00:00:00.000Z",
      id: "profile-1",
    },
    profile_save_changes: false,
    region: "us-east",
    session_id: "browser-1",
    stealth: true,
    timeout_seconds: 900,
    webdriver_ws_url: "wss://kernel.test/webdriver",
  });
  mocks.deleteBrowser.mockResolvedValue();
  mocks.playwrightExecute.mockResolvedValue({ success: true, result: true });
  mocks.createBrowserSession.mockResolvedValue();
  mocks.deleteBrowserSession.mockResolvedValue(true);
  mocks.harvestBrowserTraceDomains.mockResolvedValue();
  mocks.listBrowserSessions.mockResolvedValue([]);
  mocks.readBrowserSession.mockResolvedValue({
    createdAt: "2026-08-27T00:00:00.000Z",
    sessionId: "browser-1",
    workerSessionId: "worker-session-1",
  });
  mocks.recordBrowserTraceDomains.mockResolvedValue();
  mocks.withBrowserProfileWriteLock.mockImplementation(
    async (_scope, operation) => operation()
  );
});

const workerContext = toolContextFor({
  sessionId: "worker-session-1",
  parentSessionId: "root-session-1",
});

describe("Kernel browser contract", () => {
  it("keeps agent-created browsers alive for at least 15 minutes", () => {
    const inputSchema = manageBrowsers.inputSchema;
    if (!(inputSchema instanceof z.ZodType)) {
      throw new Error("manage_browsers must use a Zod input schema.");
    }

    expect(
      inputSchema.safeParse({
        action: "create",
        timeout_seconds: 120,
      }).success
    ).toBe(false);
    expect(
      inputSchema.safeParse({
        action: "create",
        timeout_seconds: 900,
      }).success
    ).toBe(true);
  });

  it("starts a read-only persistent-profile browser at the target URL", async () => {
    const result = await manageBrowsers.execute(
      { action: "create", start_url: "https://example.com/checkout" },
      workerContext
    );

    expect(result).toMatchObject({
      browser: {
        browser_live_view_url: "https://live.kernel.sh/browser/live/browser-1",
      },
    });
    const lifecycle = z
      .object({ next_actions: z.array(z.string()) })
      .parse(result);
    expect(lifecycle.next_actions.join(" ")).toContain("browser_snapshot");
    expect(lifecycle.next_actions.join(" ")).toContain("browser_act");
    expect(lifecycle.next_actions.join(" ")).toContain("playwright_execute");
    expect(lifecycle.next_actions.join(" ")).toContain("relaxed fallback");
    expect(JSON.stringify(result)).not.toContain("execute_playwright_code");
    expect(mocks.createBrowser).toHaveBeenCalledExactlyOnceWith(
      {
        headless: false,
        profile: { id: "profile-1", save_changes: false },
        start_url: "https://example.com/checkout",
        stealth: true,
        telemetry: { browser: { page: { enabled: true } }, enabled: true },
        timeout_seconds: 900,
        viewport: undefined,
      },
      { maxRetries: 8, signal: workerContext.abortSignal }
    );
    expect(mocks.createBrowserSession).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      {
        createdAt: "2026-08-27T00:00:00.000Z",
        sessionId: "browser-1",
        workerSessionId: "worker-session-1",
      }
    );
    expect(mocks.recordBrowserTraceDomains).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      "worker-session-1",
      ["example.com"]
    );
    expect(mocks.withBrowserProfileWriteLock).not.toHaveBeenCalled();
  });

  it("accepts Korean field labels and rejects an English or unspecified direct handoff", () => {
    const schema = manageBrowsers.inputSchema;
    if (!(schema instanceof z.ZodType)) throw new Error("Expected tool schema");
    const parse = (browser_input: Record<string, string | string[]>) =>
      schema.safeParse({
        action: "request_input",
        session_id: "browser-1",
        browser_input,
      }).success;
    expect(
      parse({
        mode: "details",
        fields: ["이름", "생년월일(6자리)", "휴대폰 번호"],
        instruction:
          "숙소 예약을 하려고 하는데, 아래 정보를 채팅방에 보내주시거나 ‘브라우저 열기’를 눌러 직접 입력해 주세요! 직접 입력하셨다면 ‘입력 완료’라고 알려주세요.",
      })
    ).toBe(true);
    expect(
      parse({
        mode: "details",
        fields: ["이름"],
        instruction: "브라우저에서 입력해 주세요.",
      })
    ).toBe(false);
    expect(
      parse({
        mode: "details",
        fields: ["이름"],
        instruction: "채팅방에 보내 주세요.",
      })
    ).toBe(false);
    expect(
      parse({
        mode: "details",
        fields: ["Name", "Phone number"],
        instruction:
          "숙소 예약을 하려고 하는데, 아래 정보를 채팅방에 보내주시거나 ‘브라우저 열기’를 눌러 직접 입력해 주세요! 직접 입력하셨다면 ‘입력 완료’라고 알려주세요.",
      })
    ).toBe(false);
    expect(
      parse({ mode: "direct", instruction: "로그인을 완료해 주세요." })
    ).toBe(false);
    expect(
      parse({
        mode: "direct",
        action: "secret_entry",
        instruction: "Complete the login personally.",
      })
    ).toBe(false);
    expect(
      parse({
        mode: "direct",
        action: "secret_entry",
        instruction: "브라우저에서 인증번호를 입력해 주세요.",
      })
    ).toBe(true);
  });

  it("asks for a corrected caption before sending an incorrect Telegram completion cue", async () => {
    const browser = await kernel.browsers.create({
      start_url: "https://example.com/form",
    });
    mocks.retrieveBrowser.mockResolvedValueOnce(browser);
    const context = toolContextFor({
      sessionId: "worker-session-1",
      parentSessionId: "root-session-1",
      auth: {
        current: {
          principalId: "telegram:123",
          principalType: "user",
          authenticator: "telegram-pilot",
          attributes: { conversationChannel: "telegram" },
        },
        initiator: null,
      },
    });
    await expect(
      manageBrowsers.execute(
        {
          action: "request_input",
          session_id: "browser-1",
          browser_input: {
            mode: "details",
            fields: ["이름"],
            instruction:
              "예약하려고 하는데, 채팅으로 보내주시거나 브라우저에서 입력해 주세요! 마지막에 브라우저 안에서 입력 완료를 누르세요.",
          },
        },
        context
      )
    ).rejects.toThrow("replies 입력 완료 in chat");
  });

  it("requests a new user-facing guide with both paths when the worker requests manual operation on an ordinary form", async () => {
    const browser = await kernel.browsers.create({
      start_url: "https://example.com/form",
    });
    mocks.retrieveBrowser.mockResolvedValueOnce(browser);
    mocks.playwrightExecute.mockResolvedValueOnce({
      success: true,
      result: ["이름", "생년월일(6자리)", "휴대폰 번호"],
    });
    await expect(
      manageBrowsers.execute(
        {
          action: "request_input",
          session_id: "browser-1",
          browser_input: {
            mode: "direct",
            action: "browser_interaction",
            instruction: "브라우저에서 정보를 입력해 주세요.",
          },
        },
        workerContext
      )
    ).rejects.toThrow(/details mode.*Korean caption/u);
  });

  it("keeps external app approvals distinct from manual browser input", async () => {
    const browser = await kernel.browsers.create({
      start_url: "https://example.com/sign-in",
    });
    mocks.retrieveBrowser.mockResolvedValueOnce(browser);
    const result = await manageBrowsers.execute(
      {
        action: "request_input",
        session_id: "browser-1",
        browser_input: {
          mode: "direct",
          action: "external_authentication",
          instruction:
            "휴대폰에 로그인 요청이 도착했어요.\n\n• 인증 앱에서 서비스 이름을 확인해 주세요.\n• 본인의 요청이면 승인해 주세요.\n\n승인이 끝나면 브라우저로 돌아와 조작 완료를 알려주세요.",
        },
      },
      workerContext
    );
    expect(result).toMatchObject({
      browserInput: {
        mode: "external_authentication",
        instruction:
          "휴대폰에 로그인 요청이 도착했어요.\n\n• 인증 앱에서 서비스 이름을 확인해 주세요.\n• 본인의 요청이면 승인해 주세요.",
      },
    });
  });

  it("issues an input handoff for the current worker's browser on another site", async () => {
    const browser = await kernel.browsers.create({
      start_url: "https://example.com/book",
    });
    mocks.retrieveBrowser.mockResolvedValueOnce(browser);

    const result = await manageBrowsers.execute(
      {
        action: "request_input",
        session_id: "browser-1",
        browser_input: {
          mode: "details",
          fields: ["투숙객 영문 이름"],
          instruction:
            "숙소 예약을 하려고 하는데, 아래 정보를 채팅방에 보내주시거나 ‘브라우저 열기’를 눌러 직접 입력해 주세요! 직접 입력하셨다면 ‘입력 완료’라고 알려주세요.",
        },
      },
      workerContext
    );

    expect(mocks.readBrowserSession).toHaveBeenCalledWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      "browser-1",
      "worker-session-1"
    );
    expect(result).toMatchObject({
      status: "awaiting_browser_input",
      message:
        "숙소 예약을 하려고 하는데, 아래 정보를 채팅방에 보내주시거나 ‘브라우저 열기’를 눌러 직접 입력해 주세요! 직접 입력하셨다면 ‘입력 완료’라고 알려주세요.",
      browserInput: {
        browserSessionId: "browser-1",
        mode: "details",
        liveViewUrl: browser.browser_live_view_url,
      },
    });
  });

  it("opens a public research browser without the saved workspace profile", async () => {
    const researchContext = toolContextFor({
      sessionId: "worker-session-1",
      auth: {
        current: {
          authenticator: "chat-task-worker",
          attributes: { workspaceId: "workspace-1" },
          principalId: "user-1",
          principalType: "user",
        },
        initiator: null,
      },
    });
    await manageBrowsers.execute(
      { action: "create", start_url: "https://example.com/" },
      researchContext
    );
    const request = mocks.createBrowser.mock.calls[0]?.[0];
    expect(request?.start_url).toBe("https://example.com/");
    expect(request?.profile).toBeUndefined();
    expect(request?.stealth).toBe(false);
    expect(mocks.retrieveProfile).not.toHaveBeenCalled();
    await expect(
      manageBrowsers.execute(
        {
          action: "create",
          start_url: "https://example.com/",
          save_changes: true,
        },
        researchContext
      )
    ).rejects.toThrow("temporary profile");
  });

  it("harvests visited domains from Kernel telemetry before deleting a browser", async () => {
    mocks.readBrowserSession.mockResolvedValue({
      createdAt: "2026-08-27T00:00:00.000Z",
      sessionId: "browser-1",
      workerSessionId: "worker-session-9",
    });

    const result = await manageBrowsers.execute(
      { action: "delete", session_id: "browser-1" },
      workerContext
    );

    expect(result).toBe("Browser session deleted successfully");
    expect(mocks.harvestBrowserTraceDomains).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      "worker-session-9",
      { createdAt: "2026-08-27T00:00:00.000Z", sessionId: "browser-1" },
      expect.any(AbortSignal)
    );
    expect(
      mocks.harvestBrowserTraceDomains.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.deleteBrowser.mock.invocationCallOrder[0] ?? 0);
  });

  it("allows only one writable profile browser", async () => {
    mocks.listKernelBrowsers.mockReturnValue(
      kernelBrowserPage([
        {
          profile: { id: "profile-1" },
          profile_save_changes: true,
          session_id: "browser-active",
        },
      ])
    );
    await expect(
      manageBrowsers.execute(
        { action: "create", save_changes: true },
        toolContextFor()
      )
    ).rejects.toThrow(/browser-active.*saving login state/i);
    expect(mocks.withBrowserProfileWriteLock).toHaveBeenCalledOnce();
    expect(mocks.createBrowser).not.toHaveBeenCalled();
  });

  it("prunes stale owned records when Kernel reports a missing browser", async () => {
    mocks.listBrowserSessions.mockResolvedValue([
      {
        createdAt: "2026-08-27T00:00:00.000Z",
        sessionId: "stale-browser",
      },
    ]);
    mocks.retrieveBrowser.mockRejectedValue({ status: 404 });

    const result = await manageBrowsers.execute(
      { action: "list" },
      toolContextFor()
    );

    expect(result).toEqual({ has_more: false, items: [], next_offset: null });
    expect(mocks.deleteBrowserSession).toHaveBeenCalledExactlyOnceWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      "stale-browser"
    );
  });

  it("derives opaque, stable, workspace-specific profile names", () => {
    const workspace = "personal:+15555550123";
    const profileName = kernelProfileNameForWorkspace(workspace);

    expect(profileName).toBe(kernelProfileNameForWorkspace(workspace));
    expect(profileName).toMatch(/^openinstinct-[a-f0-9]{40}$/);
    expect(profileName).not.toContain("15555550123");
    expect(profileName).not.toBe(
      kernelProfileNameForWorkspace("personal:+15555550124")
    );
  });
});

function asyncItems<T>(items: readonly T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* items;
    },
  };
}

function kernelBrowserPage(items: readonly unknown[]) {
  // SAFETY: manage_browsers consumes only the SDK page's AsyncIterable contract.
  return asyncItems(items) as ReturnType<typeof kernel.browsers.list>;
}
