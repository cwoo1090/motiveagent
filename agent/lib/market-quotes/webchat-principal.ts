import { telegramResearchPrincipal } from "@agent/lib/telegram-principal";
import type { ToolContext } from "eve/tools";
import { resolveModeValue, type AgentModeContext } from "@agent/lib/mode";

export function webChatMarketPrincipal(
  context: AgentModeContext & Pick<ToolContext, "channel">
) {
  const principal = context.session.auth.current;
  if (principal?.principalType !== "user" || !principal.attributes.workspaceId)
    return null;
  return resolveModeValue(context, {
    interactive:
      context.channel.kind === "channel:eve" &&
      ["authjs", "local-dev"].includes(principal.authenticator)
        ? principal
        : null,
    "chat-task-worker":
      context.channel.kind === "channel:chat-task" &&
      principal.authenticator === "chat-task-worker"
        ? principal
        : null,
  });
}

export function marketChartPrincipal(
  context: AgentModeContext & Pick<ToolContext, "channel">
) {
  return telegramResearchPrincipal(context) ?? webChatMarketPrincipal(context);
}
