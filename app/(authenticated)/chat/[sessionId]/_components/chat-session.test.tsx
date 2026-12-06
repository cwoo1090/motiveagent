import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import type { api } from "@web/trpc/client";
import type { ReplyAnchor } from "./conversation";

type FindingsQuery = (
  ...args: Parameters<typeof api.chats.findings.useQuery>
) => { data?: readonly { id: string; text: string }[] };

interface Mocks {
  activityEvents: readonly unknown[] | undefined;
  agent: {
    events: readonly unknown[];
    hasOlder: boolean;
    isLoadingOlder: boolean;
    loadOlder: Mock<() => Promise<void>>;
    send: Mock<() => Promise<void>>;
  };
  conversationAgent: unknown;
  findings: Mock<FindingsQuery>;
  focus: Mock<(options?: FocusOptions) => void>;
  reply?: (anchor: ReplyAnchor) => void;
  conversationFindings: unknown;
  inputAgent: unknown;
  sessionId: string | undefined;
}

const mocks = vi.hoisted<Mocks>(() => ({
  activityEvents: undefined,
  agent: {
    events: [],
    hasOlder: true,
    isLoadingOlder: false,
    loadOlder: vi.fn<() => Promise<void>>(),
    send: vi.fn<() => Promise<void>>(),
  },
  conversationAgent: undefined,
  findings: vi.fn<FindingsQuery>(),
  focus: vi.fn<(options?: FocusOptions) => void>(),
  conversationFindings: undefined,
  inputAgent: undefined,
  sessionId: undefined,
}));

vi.mock("./use-session-agent", () => ({
  useSessionAgent: (sessionId: string) => {
    mocks.sessionId = sessionId;
    return mocks.agent;
  },
}));

vi.mock("./conversation", () => ({
  ChatConversation: ({
    agent,
    findings,
    onReply,
  }: {
    agent: unknown;
    findings: unknown;
    onReply: (anchor: ReplyAnchor) => void;
  }) => {
    mocks.conversationAgent = agent;
    mocks.conversationFindings = findings;
    mocks.reply = onReply;
    return <div>Conversation</div>;
  },
}));

vi.mock("./input", () => ({
  ChatInput: ({
    agent,
    textareaRef,
  }: {
    agent: unknown;
    textareaRef: { current: Pick<HTMLTextAreaElement, "focus"> | null };
  }) => {
    mocks.inputAgent = agent;
    textareaRef.current = { focus: mocks.focus };
    return <div>Input</div>;
  },
}));

vi.mock("./activity", () => ({
  SubagentPanel: ({ events }: { events: readonly unknown[] }) => {
    mocks.activityEvents = events;
    return <aside>Activity</aside>;
  },
}));

vi.mock("@web/trpc/client", () => ({
  api: {
    chats: {
      findings: { useQuery: mocks.findings },
      tasks: { useQuery: () => ({ data: undefined }) },
      cancelTask: {
        useMutation: () => ({ mutateAsync: async () => undefined }),
      },
    },
  },
}));

import { ChatSession } from "./chat-session";

describe("chat session", () => {
  beforeEach(() => {
    mocks.activityEvents = undefined;
    mocks.agent.loadOlder.mockReset().mockResolvedValue(undefined);
    mocks.agent.send.mockReset().mockResolvedValue(undefined);
    mocks.conversationAgent = undefined;
    mocks.conversationFindings = undefined;
    mocks.findings.mockReset().mockReturnValue({});
    mocks.focus.mockClear();
    mocks.inputAgent = undefined;
    mocks.sessionId = undefined;
  });

  it("restores findings for the routed chat and refreshes while the tab is visible", () => {
    const rows = [{ id: "existing-finding", text: "New contract" }];
    mocks.findings.mockReturnValue({ data: rows });
    renderToStaticMarkup(
      <ChatSession sessionId="original-conversation" pollForFindings />
    );
    expect(mocks.findings).toHaveBeenCalledWith(
      { sessionId: "original-conversation" },
      expect.objectContaining({
        refetchInterval: 15_000,
        refetchIntervalInBackground: false,
        refetchOnMount: "always",
        refetchOnReconnect: "always",
        refetchOnWindowFocus: "always",
      })
    );
    expect(mocks.conversationFindings).toBe(rows);
    expect(mocks.focus).not.toHaveBeenCalled();
    mocks.reply?.({
      messageId: "finding:existing-finding",
      findingId: "existing-finding",
      text: "New contract",
    });
    expect(mocks.focus).toHaveBeenCalledExactlyOnceWith({
      preventScroll: true,
    });
  });

  it("loads the routed session through the paginated agent", () => {
    const markup = renderToStaticMarkup(
      <ChatSession
        initialUsage={{ costUsd: null, inputTokens: 3, outputTokens: 2 }}
        sessionId="session/one"
      />
    );

    expect(mocks.sessionId).toBe("session/one");
    expect(mocks.agent.send).not.toHaveBeenCalled();
    expect(mocks.conversationAgent).toBe(mocks.agent);
    expect(mocks.inputAgent).toBe(mocks.agent);
    expect(mocks.activityEvents).toBe(mocks.agent.events);
    expect(markup).toContain("Conversation");
    expect(markup).toContain("Input");
    expect(markup).toContain("Activity");
  });
});
