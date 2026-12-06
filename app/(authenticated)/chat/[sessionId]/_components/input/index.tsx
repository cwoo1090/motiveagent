import { SquareIcon, XIcon } from "lucide-react";
import type { Ref } from "react";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@web/components/ai-elements/prompt-input";
import {
  messageContent,
  privateMessageInput,
} from "../../../_lib/message-input";
import { api } from "@web/trpc/client";
import { Button } from "@web/components/ui/button";
import type { ChatAgent } from "../chat-agent";
import type { ReplyAnchor } from "../conversation";

export function ChatInput({
  agent,
  latestVisibleFindingId,
  replyTo,
  onClearReply,
  sessionId,
  textareaRef,
}: {
  readonly agent: Pick<ChatAgent, "cancel" | "messages" | "send" | "status">;
  readonly latestVisibleFindingId?: string;
  readonly replyTo?: ReplyAnchor & { readonly taskStatus?: string };
  readonly onClearReply?: () => void;
  readonly sessionId?: string;
  readonly textareaRef?: Ref<HTMLTextAreaElement>;
}) {
  const { mutate: saveChat } = api.chats.save.useMutation();
  const isBusy = agent.status === "submitted" || agent.status === "streaming";
  const isRestoring =
    agent.status === "resuming" && agent.messages.length === 0;
  const handleSubmit = async (message: PromptInputMessage) => {
    const text = message.text.trim();
    if (isRestoring) throw new Error("The conversation is still loading.");
    if (text.length === 0 && !message.files.length) return;

    if (sessionId !== undefined) saveChat({ sessionId });
    let clientContext;
    if (replyTo?.findingId) {
      clientContext = {
        findingId: replyTo.findingId,
        replyToMessageId: replyTo.messageId,
      };
    } else if (replyTo) {
      clientContext = {
        replyToMessageId: replyTo.messageId,
        replyToText: replyTo.text,
        chatTaskId: replyTo.taskId ?? null,
        chatTaskStatus: replyTo.taskStatus ?? null,
      };
    } else if (latestVisibleFindingId) {
      clientContext = { latestVisibleFindingId };
    }
    await agent.send(
      messageContent(await privateMessageInput(message, sessionId)),
      {
        clientContext,
      }
    );
    if (replyTo) onClearReply?.();
  };

  return (
    <div className="absolute bottom-0 left-1/2 z-20 mx-auto w-full max-w-3xl -translate-x-1/2 bg-linear-to-t from-background via-background to-transparent px-4 pt-4 pb-6 sm:px-6">
      <PromptInput compact onSubmit={handleSubmit} retainUntilAccepted>
        {replyTo ? (
          <div className="mx-3 mt-2 flex items-center gap-2 border-s-2 border-muted-foreground/40 ps-2 type-caption text-muted-foreground">
            <span className="flex-1 truncate">{replyTo.text}</span>
            <Button
              aria-label="답장 대상 해제"
              onClick={onClearReply}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </div>
        ) : null}
        <PromptInputBody>
          <PromptInputTextarea
            className="min-h-0"
            placeholder="Send a message…"
            ref={textareaRef}
          />
        </PromptInputBody>
        <PromptInputFooter>
          <PromptInputTools />
          {isBusy ? (
            <Button
              aria-label="현재 응답 중지"
              onClick={() => void agent.cancel()}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <SquareIcon />
            </Button>
          ) : null}
          <PromptInputSubmit disabled={isRestoring} />
        </PromptInputFooter>
      </PromptInput>
    </div>
  );
}
