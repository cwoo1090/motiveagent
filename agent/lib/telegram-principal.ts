import { z } from "zod";
import { scheduledRunIdentity } from "./schedules/identity";
import type { AgentModeContext } from "./mode";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { isConfiguredTelegramUser } from "@shared/identity/telegram";

export function invitedTelegramPrincipal({
  session,
  channel,
}: AgentModeContext & { channel?: { kind: string } }) {
  const caller = session.auth.current;
  if (
    (channel && channel.kind !== "channel:telegram") ||
    caller?.principalType !== "user" ||
    caller.authenticator !== "telegram-pilot" ||
    caller.attributes.conversationChannel !== "telegram" ||
    !/^telegram:[1-9]\d{0,15}$/u.test(caller.principalId) ||
    !(
      isConfiguredTelegramUser(caller.principalId.slice("telegram:".length)) ||
      caller.attributes.telegramInviteUserId ===
        caller.principalId.slice("telegram:".length)
    ) ||
    caller.attributes.workspaceId !==
      accessScopeForUser(caller.principalId).workspaceId
  )
    return null;
  return caller;
}

const telegramChatId = z.string().regex(/^[1-9]\d{0,15}$/u);

// A scheduler mints this recipient only after checking the private chat owner
// and current grant. The model resolver verifies the lease on every step.
export function scheduledTelegramPrincipal({
  channel,
  session,
}: AgentModeContext & { channel: { kind: string } }) {
  const current = session.auth.current;
  const caller =
    current?.authenticator === "scheduled-input"
      ? session.auth.initiator
      : current;
  // Resuming a waiting job changes the current delivery identity. Its original
  // worker retains the lease; the signed answer must identify that same run.
  if (
    current?.authenticator === "scheduled-input" &&
    (!caller ||
      current.issuer !== "open-instinct" ||
      current.principalType !== "user" ||
      current.principalId !== caller.principalId ||
      current.attributes.conversationChannel !== "telegram" ||
      current.attributes.workspaceId !== caller.attributes.workspaceId ||
      current.attributes.conversationId !== caller.attributes.conversationId ||
      current.attributes.scheduleId !== caller.attributes.scheduleId ||
      current.attributes.scheduledRunId !== caller.attributes.scheduledRunId)
  )
    return null;
  const chatId = telegramChatId.safeParse(
    caller?.attributes.conversationId
  ).data;
  if (
    channel.kind !== "channel:scheduled-run" ||
    caller?.authenticator !== "scheduled-worker" ||
    caller.principalType !== "user" ||
    caller.attributes.conversationChannel !== "telegram" ||
    !chatId ||
    caller.principalId !== `telegram:${chatId}` ||
    caller.attributes.workspaceId !==
      accessScopeForUser(caller.principalId).workspaceId ||
    !scheduledRunIdentity(session.auth)
  )
    return null;
  return caller;
}

export function telegramResearchPrincipal(
  context: AgentModeContext & { channel: { kind: string } }
) {
  return (
    invitedTelegramPrincipal(context) ?? scheduledTelegramPrincipal(context)
  );
}
