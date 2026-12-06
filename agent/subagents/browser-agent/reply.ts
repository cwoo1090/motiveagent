import type { LanguageModelMiddleware } from "ai";
import {
  browserReplyOnlyDescription,
  taskCompletionSchema,
} from "./lib/completion";

const replyTool = "eve__reply";
const textReply = taskCompletionSchema.strict();

type ModelParams = Parameters<
  NonNullable<LanguageModelMiddleware["wrapGenerate"]>
>[0]["params"];

function availableReply({ tools, toolChoice }: ModelParams) {
  if (
    toolChoice?.type === "none" ||
    (toolChoice?.type === "tool" && toolChoice.toolName !== replyTool)
  )
    return undefined;
  return tools?.find(
    (tool) => tool.type === "function" && tool.name === replyTool
  );
}

function onlyReplyOffered(params: ModelParams) {
  return (
    params.tools?.length === 1 && availableReply(params)?.name === replyTool
  );
}

function checkRecoveryPart(part: {
  type: string;
  toolName?: string;
  providerExecuted?: boolean;
}) {
  if (
    part.type === "tool-result" ||
    part.type === "tool-approval-request" ||
    ((part.type === "tool-call" || part.type === "tool-input-start") &&
      (part.toolName !== replyTool || part.providerExecuted))
  ) {
    throw new Error(
      "Only eve__reply is available during browser result recovery."
    );
  }
}

// A delegated turn with an output schema settles through Eve's reply tool.
// A worker can produce its exact payload as final text instead.
function replyFromText(text: string) {
  if (!text.trimStart().startsWith("{")) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const result = textReply.safeParse(value);
  // Legacy login handoffs did not carry the signed browser-input receipt.
  if (!result.success || result.data.status === "awaiting_login")
    return undefined;
  return submitReply(result.data);
}

function submitReply(
  completion: ReturnType<typeof taskCompletionSchema.parse>
) {
  return {
    type: "tool-call" as const,
    toolCallId: crypto.randomUUID(),
    toolName: replyTool,
    input: JSON.stringify(completion),
  };
}

// Forward only the tool result in this step. Earlier handoffs can already
// have been answered, and page content cannot issue a handoff.
function issuedHandoff(params: ModelParams) {
  if (!availableReply(params)) return undefined;
  const latest = params.prompt.at(-1);
  if (latest?.role !== "tool") return undefined;
  for (const part of latest.content) {
    if (
      part.type !== "tool-result" ||
      part.toolName !== "manage_browsers" ||
      part.output.type !== "json"
    )
      continue;
    const result = taskCompletionSchema.safeParse(part.output.value);
    if (result.success && result.data.status === "awaiting_browser_input")
      return submitReply(result.data);
  }
  return undefined;
}

const handoffFinish = {
  finishReason: { unified: "tool-calls", raw: undefined },
  usage: {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  },
} as const;

export const browserReplyMiddleware: LanguageModelMiddleware = {
  async transformParams({ params }) {
    const choice = params.toolChoice;
    // Ember accepts automatic tool selection. Express restrictions with the
    // set of tools offered, including an empty set when tools are disabled.
    if (choice?.type === "none") {
      return { ...params, tools: undefined, toolChoice: undefined };
    }
    const reply = availableReply(params);
    if (
      reply?.type === "function" &&
      reply.inputSchema.description === browserReplyOnlyDescription
    ) {
      return { ...params, tools: [reply], toolChoice: { type: "auto" } };
    }
    const tools =
      choice?.type === "tool"
        ? params.tools?.filter((tool) => tool.name === choice.toolName)
        : params.tools;
    return {
      ...params,
      tools,
      toolChoice: tools?.length ? { type: "auto" } : undefined,
    };
  },
  async wrapGenerate({ doGenerate, params }) {
    const handoff = issuedHandoff(params);
    if (handoff) return { ...handoffFinish, warnings: [], content: [handoff] };
    const result = await doGenerate();
    if (onlyReplyOffered(params)) {
      result.content.forEach(checkRecoveryPart);
    }
    if (!availableReply(params) || result.finishReason.unified !== "stop")
      return result;
    const content = result.content.filter((part) => part.type !== "reasoning");
    if (content.length !== 1 || content[0]?.type !== "text") return result;
    const call = replyFromText(content[0].text);
    if (!call) return result;
    return {
      ...result,
      content: [...result.content, call],
      finishReason: { ...result.finishReason, unified: "tool-calls" },
    };
  },
  async wrapStream({ doStream, params }) {
    const handoff = issuedHandoff(params);
    if (handoff)
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue(handoff);
            controller.enqueue({ type: "finish", ...handoffFinish });
            controller.close();
          },
        }),
      };
    const result = await doStream();
    if (!availableReply(params)) return result;
    const replyOnly = onlyReplyOffered(params);
    let eligible = true;
    let id: string | undefined;
    let ended = false;
    let text = "";
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (replyOnly) checkRecoveryPart(part);
            if (eligible) {
              switch (part.type) {
                case "text-start":
                  eligible = id === undefined;
                  id = part.id;
                  break;
                case "text-delta":
                  eligible = part.id === id && !ended;
                  if (eligible) text += part.delta;
                  break;
                case "text-end":
                  eligible = part.id === id && !ended;
                  ended = true;
                  break;
                case "finish": {
                  const call =
                    ended && part.finishReason.unified === "stop"
                      ? replyFromText(text)
                      : undefined;
                  eligible = false;
                  if (call) {
                    controller.enqueue(call);
                    controller.enqueue({
                      ...part,
                      finishReason: {
                        ...part.finishReason,
                        unified: "tool-calls",
                      },
                    });
                    return;
                  }
                  break;
                }
                case "stream-start":
                case "response-metadata":
                case "reasoning-start":
                case "reasoning-delta":
                case "reasoning-end":
                case "raw":
                  break;
                default:
                  // An action, error, attachment, or other output needs its native handling.
                  eligible = false;
              }
              if (!eligible) text = "";
            }
            controller.enqueue(part);
          },
        })
      ),
    };
  },
};
