import {
  calls,
  runs,
  turn,
  type RunObservation,
  type SessionView,
} from "eve/events";
import { z } from "zod";

export const marketPriceAnswer = z.object({
  status: z.literal("available"),
  webChatPriceReply: z.string().min(1).max(1_400),
  webChatPriceLabel: z.string().min(1).max(500).optional(),
});

export function isPriceLookup(name: string) {
  return name === "get_market_quote" || name === "get_market_candles";
}

// Eve continues if a nonterminal tool shared the step. Only publish the confirmed
// terminal run, and preserve each quote if the user requested several prices.
export function deliveredMarketPrices(
  view: SessionView,
  turnId: string,
  earlierRun?: RunObservation
) {
  const latest =
    earlierRun ??
    (turn(view, turnId)?.outcome === "completed"
      ? runs(view, { turnId }).at(-1)
      : undefined);
  if (latest?.outcome !== "completed" || latest.finishReason !== "tool-calls")
    return null;
  const batch = calls(view, { runId: latest.runId, turnId });
  const prices = [];
  let immediate = false;
  for (const call of batch) {
    if (call.kind !== "tool" || call.outcome !== "completed") return null;
    if (!isPriceLookup(call.name)) {
      if (
        [
          "start-chat-task",
          "start-chat-tasks",
          "send-immediate-answer",
          "send_message",
        ].includes(call.name)
      ) {
        if (call.name === "start-chat-task" || call.name === "start-chat-tasks")
          immediate = true;
        continue;
      }
      return null;
    }
    const ready = marketPriceAnswer.safeParse(call.output).data;
    if (!ready) return null;
    prices.push(ready);
  }
  return prices.length
    ? {
        text: [
          ...new Set(
            prices.map((price) =>
              prices.length > 1 && price.webChatPriceLabel
                ? price.webChatPriceLabel + " · " + price.webChatPriceReply
                : price.webChatPriceReply
            )
          ),
        ].join("\n\n"),
        purpose: immediate ? ("immediate" as const) : ("final" as const),
      }
    : null;
}
