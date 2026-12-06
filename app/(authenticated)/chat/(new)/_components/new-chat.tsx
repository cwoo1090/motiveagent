"use client";

import { useEveAgent } from "eve/react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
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
  chatTitle,
  messageContent,
  privateMessageInput,
} from "../../_lib/message-input";
import { TypingIndicator } from "../../_components/typing-indicator";
import { api } from "@web/trpc/client";

export function NewChat() {
  const router = useRouter();
  const { mutateAsync: saveChat } = api.chats.save.useMutation();
  const pendingTitle = useRef<string | undefined>(undefined);
  const isSubmitting = useRef(false);
  const [showTyping, setShowTyping] = useState(false);
  const navigationStarted = useRef(false);
  const agent = useEveAgent({
    onSessionChange(session) {
      if (session === undefined || navigationStarted.current) return;
      navigationStarted.current = true;
      const path = `/chat/${encodeURIComponent(session.sessionId)}`;
      void saveChat({
        sessionId: session.sessionId,
        title: pendingTitle.current,
      })
        .catch(() => undefined)
        .then(() => {
          router.replace(path);
          return undefined;
        });
      pendingTitle.current = undefined;
    },
  });

  const handleSubmit = async (message: PromptInputMessage) => {
    const text = message.text.trim();
    if (
      (text.length === 0 && message.files.length === 0) ||
      isSubmitting.current
    ) {
      return;
    }
    isSubmitting.current = true;
    setShowTyping(true);
    try {
      const prepared = await privateMessageInput(message);
      pendingTitle.current = chatTitle(prepared);
      await agent.send(messageContent(prepared));
    } finally {
      isSubmitting.current = false;
      setShowTyping(false);
    }
  };

  return (
    <>
      {showTyping ? <TypingIndicator /> : null}
      <PromptInput compact onSubmit={handleSubmit}>
        <PromptInputBody>
          <PromptInputTextarea
            className="min-h-0"
            placeholder="Send a message…"
          />
        </PromptInputBody>
        <PromptInputFooter>
          <PromptInputTools />
          <PromptInputSubmit />
        </PromptInputFooter>
      </PromptInput>
    </>
  );
}
