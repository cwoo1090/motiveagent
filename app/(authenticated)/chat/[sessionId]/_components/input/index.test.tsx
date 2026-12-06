import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi, type Mock } from "vitest";
import type { ReactNode } from "react";
import type { PromptInputMessage } from "@web/components/ai-elements/prompt-input";
import type { ChatAgent } from "../chat-agent";
import { ChatInput } from ".";

const mocks = vi.hoisted<{
  submit?: (message: PromptInputMessage) => Promise<void>;
  send: Mock<ChatAgent["send"]>;
  save: Mock<(input: { sessionId: string }) => void>;
}>(() => ({
  submit: undefined,
  send: vi.fn<ChatAgent["send"]>(),
  save: vi.fn<(input: { sessionId: string }) => void>(),
}));
vi.mock("@web/trpc/client", () => ({
  api: { chats: { save: { useMutation: () => ({ mutate: mocks.save }) } } },
}));
vi.mock("@web/components/ai-elements/prompt-input", () => ({
  PromptInput: ({
    children,
    onSubmit,
  }: {
    children: ReactNode;
    onSubmit: (message: PromptInputMessage) => Promise<void>;
  }) => {
    mocks.submit = onSubmit;
    return <form>{children}</form>;
  },
  PromptInputBody: ({ children }: { children: ReactNode }) => children,
  PromptInputFooter: ({ children }: { children: ReactNode }) => children,
  PromptInputTextarea: () => <textarea />,
  PromptInputTools: () => null,
  PromptInputSubmit: () => <button type="submit">Send</button>,
}));

const agent = {
  cancel: vi.fn<ChatAgent["cancel"]>(),
  messages: [],
  send: mocks.send,
  status: "ready" as const,
};
beforeEach(() => {
  mocks.send.mockReset().mockResolvedValue(undefined);
});

it("keeps the quoted target after rejection and clears it only at admission", async () => {
  const clear = vi.fn<() => void>();
  renderToStaticMarkup(
    <ChatInput
      agent={agent}
      onClearReply={clear}
      replyTo={{ messageId: "original:user", text: "기존 질문" }}
    />
  );
  const message = { files: [], text: "다시 설명해 줘" };
  mocks.send.mockRejectedValueOnce(new Error("request rejected"));
  await expect(mocks.submit?.(message)).rejects.toThrow("request rejected");
  expect(clear).not.toHaveBeenCalled();

  const admitted = Promise.withResolvers<undefined>();
  mocks.send.mockReturnValueOnce(admitted.promise);
  const second = mocks.submit?.(message);
  expect(clear).not.toHaveBeenCalled();
  admitted.resolve(undefined);
  await second;
  expect(clear).toHaveBeenCalledOnce();
});

it("declines a submission while the session is still restoring", async () => {
  const clear = vi.fn<() => void>();
  renderToStaticMarkup(
    <ChatInput agent={{ ...agent, status: "resuming" }} onClearReply={clear} />
  );
  await expect(mocks.submit?.({ files: [], text: "작성 중" })).rejects.toThrow(
    "still loading"
  );
  expect(mocks.send).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it("sends only the explicit finding reference when replying", async () => {
  const id = "6f699839-6704-4e11-b57d-85aacd269b22";
  renderToStaticMarkup(
    <ChatInput
      agent={agent}
      sessionId="original"
      latestVisibleFindingId="another"
      replyTo={{
        findingId: id,
        messageId: `finding:${id}`,
        text: "Untrusted preview",
      }}
    />
  );
  await mocks.submit?.({ files: [], text: "이번에는 후공정만 봐줘" });
  expect(mocks.send).toHaveBeenCalledWith("이번에는 후공정만 봐줘", {
    clientContext: { findingId: id, replyToMessageId: `finding:${id}` },
  });
});

it("sends the latest visible finding only in an otherwise unquoted reply", async () => {
  const id = "6f699839-6704-4e11-b57d-85aacd269b22";
  renderToStaticMarkup(
    <ChatInput agent={agent} sessionId="original" latestVisibleFindingId={id} />
  );
  await mocks.submit?.({ files: [], text: "그 기준을 고쳐줘" });
  expect(mocks.send).toHaveBeenCalledWith("그 기준을 고쳐줘", {
    clientContext: { latestVisibleFindingId: id },
  });
  renderToStaticMarkup(
    <ChatInput
      agent={agent}
      sessionId="original"
      latestVisibleFindingId={id}
      replyTo={{ messageId: "request:user", text: "별개의 원래 질문" }}
    />
  );
  await mocks.submit?.({ files: [], text: "이쪽 질문으로" });
  expect(mocks.send).toHaveBeenLastCalledWith("이쪽 질문으로", {
    clientContext: {
      chatTaskId: null,
      chatTaskStatus: null,
      replyToMessageId: "request:user",
      replyToText: "별개의 원래 질문",
    },
  });
});
