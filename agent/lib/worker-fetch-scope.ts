import { z } from "zod";
import type { AgentModeContext } from "@agent/lib/mode";

export const workerFetchScopeSchema = z.object({
  taskId: z.string().min(1),
  revision: z.string().min(1),
});

// The runtime records this stamp on the raw tool result. Model-written tool
// arguments and visible citations cannot assign evidence to a task revision.
export function workerFetchScope(context: AgentModeContext) {
  const caller = context.session.auth.current ?? context.session.auth.initiator;
  if (
    caller?.authenticator !== "chat-task-worker" &&
    caller?.authenticator !== "personal-review-worker"
  )
    return undefined;
  const scope = workerFetchScopeSchema.safeParse({
    taskId: caller.attributes.chatTaskId,
    revision: caller.attributes.chatTaskRevision,
  });
  return scope.success ? scope.data : undefined;
}
