import { defineState } from "eve/context";
import type { TelegramTaskRoute } from "@db/schema/telegram-task-deliveries";

export const chatTaskOrigin = defineState<{
  turnId: string;
  messageId: string;
  revision?: number;
  hasEarlierInput?: boolean;
  text: string;
  hasFiles?: boolean;
  telegram?: Pick<
    TelegramTaskRoute,
    "chatId" | "messageId" | "topicId" | "conversationStart"
  > & { sessionId: string };
  memorySource?: { sourceId: string; observedAt: string };
} | null>("openinstinct.chat-task-origin", () => null);
