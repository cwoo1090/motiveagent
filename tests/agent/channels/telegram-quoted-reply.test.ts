import type { TelegramMessage } from "eve/channels/telegram";
import { beforeEach, expect, it, vi } from "vitest";
import { quotedTelegramReply } from "@agent/lib/telegram-quoted-reply";
import { readTelegramMessageAnchor } from "@db/services/telegram-message-anchors";
import {
  getPublishedChatFinding,
  type getLatestChatFinding,
} from "@db/services/chat-findings";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock("@db/services/telegram-message-anchors", () => ({
  readTelegramMessageAnchor: vi.fn<typeof readTelegramMessageAnchor>(),
}));
vi.mock("@db/services/chat-findings", () => ({
  getPublishedChatFinding: vi.fn<typeof getPublishedChatFinding>(),
  getLatestChatFinding: vi.fn<typeof getLatestChatFinding>(),
}));
const scope = accessScopeForUser("telegram:123");
const actor = {
  principalType: "user" as const,
  authenticator: "telegram-pilot",
  principalId: scope.userId,
  attributes: {
    conversationChannel: "telegram",
    workspaceId: scope.workspaceId,
  },
};
const chat = { id: "123", type: "private" as const };
const reference = {
  chat,
  messageId: "10",
  messageThreadId: 1,
  text: "Earlier finding.",
};
const incoming: TelegramMessage = {
  chat,
  messageThreadId: 1,
  messageId: "15",
  from: { id: "123", isBot: false },
  text: "I meant share count, not profits.",
  caption: "",
  attachments: [],
  raw: {},
  replyToMessage: reference,
};
beforeEach(() => vi.resetAllMocks());
it("supplies quoted text and scoped task and chart references from a delivered receipt", async () => {
  const anchor = {
    sessionId: "session-1",
    chartId: "chart",
    taskId: "task",
    findingId: null,
  };
  vi.mocked(readTelegramMessageAnchor).mockResolvedValue(anchor);
  const result = await quotedTelegramReply(incoming, actor, 0);
  expect(readTelegramMessageAnchor).toHaveBeenCalledWith(scope, 1, 0, "10");
  expect(result.auth.attributes).toMatchObject({
    telegramQuotedSessionId: "session-1",
    telegramQuotedChartId: "chart",
    telegramQuotedTaskId: "task",
  });
  expect(result.context?.join(" ")).toContain("Earlier finding.");
});
it("requires a scoped live finding before setting the note correction basis", async () => {
  const findingId = "5eecda7b-de8c-48ea-a1c7-5f67d52e2e23";
  vi.mocked(readTelegramMessageAnchor).mockResolvedValue({
    sessionId: "session-1",
    findingId,
    chartId: null,
    taskId: null,
  });
  vi.mocked(getPublishedChatFinding).mockResolvedValue(null);
  const result = await quotedTelegramReply(incoming, actor, 0);
  expect(getPublishedChatFinding).toHaveBeenCalledWith(
    expect.any(String),
    scope,
    "session-1",
    findingId
  );
  expect(result.auth.attributes.webChatFindingUnavailable).toBe("1");
  expect(result.auth.attributes.webChatFindingNoteId).toBeUndefined();
});
it("binds a native correction to the published finding's exact note and revision", async () => {
  const id = "5eecda7b-de8c-48ea-a1c7-5f67d52e2e23";
  const noteId = "9a41fb06-e166-4993-9904-5c51c38f4572";
  vi.mocked(readTelegramMessageAnchor).mockResolvedValue({
    sessionId: "session-1",
    findingId: id,
    taskId: null,
    chartId: null,
  });
  vi.mocked(getPublishedChatFinding).mockResolvedValue({
    kind: "filing",
    id,
    noteId,
    noteRevision: 7,
    scopeKey: "owned-scope",
    title: "Filing",
    text: "Earlier result.",
    originMessageId: "old",
    originText: "Prior question",
    sourceLabel: "Filing",
    sourceUrl: "https://example.com/filing",
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  const result = await quotedTelegramReply(
    incoming,
    {
      ...actor,
      attributes: { ...actor.attributes, webChatMemoryWrite: "explicit" },
    },
    0
  );
  expect(result.auth.attributes).toMatchObject({
    webChatFindingId: id,
    webChatFindingNoteId: noteId,
    webChatFindingNoteRevision: "7",
    webChatFindingScopeKey: "owned-scope",
    webChatMemoryWrite: "explicit",
  });
  expect(result.context?.join(" ")).toContain("Earlier result.");
});
it("drops old-reset, foreign-chat and other-topic quotes before record lookup", async () => {
  await Promise.all(
    (
      [
        [10, reference],
        [0, { ...reference, chat: { ...chat, id: "234" } }],
        [0, { ...reference, messageThreadId: 2 }],
      ] as const
    ).map(async ([reset, reply]) => {
      expect(
        await quotedTelegramReply(
          { ...incoming, replyToMessage: reply },
          actor,
          reset
        )
      ).toEqual({ auth: actor });
    })
  );
  expect(readTelegramMessageAnchor).not.toHaveBeenCalled();
});
