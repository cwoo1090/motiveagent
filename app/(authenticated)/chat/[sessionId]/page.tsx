import { ChatSession } from "./_components/chat-session";
import { readChat } from "@db/services/chats";
import { isWebChatPilotAvailable } from "@db/services/webchat-pilot";
import { env } from "@shared/environment";
import { requireRequestScope } from "@web/auth/request-scope";

export default async function ChatSessionPage({
  params,
}: PageProps<"/chat/[sessionId]">) {
  const { sessionId } = await params;
  const scope = await requireRequestScope();
  const chat = await readChat(scope, sessionId);
  return (
    <ChatSession
      pollForFindings={
        env.MOTIVE_DART_RESEARCH === "1" ||
        isWebChatPilotAvailable(scope) ||
        Boolean(
          env.DART_API_KEY ??
          env.SEC_EDGAR_USER_AGENT ??
          env.EXA_API_KEY ??
          env.MOTIVE_PRICE_WATCHES
        )
      }
      initialUsage={chat?.usage}
      key={sessionId}
      sessionId={sessionId}
    />
  );
}
