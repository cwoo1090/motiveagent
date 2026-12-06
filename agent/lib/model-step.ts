import type { JsonObject } from "eve/events";
import type { LanguageModelMiddleware } from "ai";

// Eve reads the ordinary stream for these fixed menu steps. The verified
// evidence goes to the root agent for its ordinary conversational reply.
export function localModelStep(
  tool?: { name: string; input: JsonObject },
  text?: string
): Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>> {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (tool) {
          controller.enqueue({
            type: "tool-call",
            toolCallId: crypto.randomUUID(),
            toolName: tool.name,
            input: JSON.stringify(tool.input),
          });
        } else if (text) {
          controller.enqueue({ type: "text-start", id: "reply" });
          controller.enqueue({
            type: "text-delta",
            id: "reply",
            delta: text,
          });
          controller.enqueue({ type: "text-end", id: "reply" });
        }
        controller.enqueue({
          type: "finish",
          finishReason: {
            unified: tool ? "tool-calls" : "stop",
            raw: undefined,
          },
          usage: {
            inputTokens: {
              total: 0,
              noCache: 0,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: { total: 0, text: 0, reasoning: 0 },
          },
        });
        controller.close();
      },
    }),
  };
}
