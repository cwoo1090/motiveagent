import type { DynamicContext } from "eve";
import { calls } from "eve/events";

// A task may have started after an HTTP message was accepted into the queue.
export function hasWebChatResearch(context: DynamicContext) {
  return (
    context.session.auth.current?.attributes.webChatResearchSession ===
      context.session.id ||
    ["start-chat-task", "start-chat-tasks"].some((name) =>
      calls(context.view, { kind: "tool", name }).some(
        (call) => call.outcome === "completed"
      )
    )
  );
}
