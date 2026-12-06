import { defineTool } from "eve/tools";
import { z } from "zod";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { cancelTelegramResearchTask } from "@db/services/telegram-task-control";
import { cancelChatTask } from "@db/services/chat-tasks";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";

export const cancelChatTaskTool = defineTool({
  description:
    "Stop one independent research task when the user asks. Use the task ID from the selected reply or the matching task in this chat.",
  inputSchema: z.strictObject({ taskId: z.uuid() }),
  async execute({ taskId }, context) {
    const caller = context.session.auth.current;
    if (!caller) throw new Error("An authenticated user is required.");
    const cancel =
      context.channel.kind === "channel:telegram"
        ? cancelTelegramResearchTask
        : cancelChatTask;
    const cancelledId = await cancel(
      scopeFromPrincipal(caller),
      taskId,
      context.session.id
    );
    if (!cancelledId) return { status: "not_running" as const };
    await stopChatTaskWorker(cancelledId);
    return { taskId: cancelledId, status: "cancelled" as const };
  },
});
