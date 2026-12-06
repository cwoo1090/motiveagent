import type { EveEvalContext, EveEvalTurn } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";
import { z } from "zod";
import { sendMessageOutputSchema } from "@shared/chat/message-delivery";

export const agentEvalTags = ["agent", "behavior"] as const;

export async function requireDeliveredText(
  t: EveEvalContext,
  turn: EveEvalTurn,
  mode: "single" | "final" | "final-body" = "single"
) {
  const delivery = turn.requireToolCall("send_message", {
    status: "completed",
    output: (output) => {
      if (mode === "single") return true;
      const parsed = sendMessageOutputSchema.safeParse(output);
      return (
        parsed.success &&
        parsed.data.kind === "message" &&
        parsed.data.purpose !== "progress"
      );
    },
  });
  const parsed = sendMessageOutputSchema.safeParse(delivery.output);
  const message =
    parsed.success && parsed.data.kind === "message" ? parsed.data : undefined;
  let bubbles = message?.bubbles;
  if (mode === "final-body" && bubbles && delivery.input.followUp != null) {
    bubbles = bubbles.slice(0, -1);
  }
  const text =
    mode === "single"
      ? message?.text
      : (message?.text ?? bubbles?.join("\n\n"));
  const parsedText = z.string().trim().min(1).safeParse(text);

  await t.require(parsedText.success, equals(true));
  if (!parsedText.success) {
    throw new Error("send_message did not deliver non-empty text.");
  }
  return parsedText.data;
}

export function assertPlainTextDelivery(t: EveEvalContext, text: string) {
  t.check(
    text,
    satisfies<string>(
      (value) =>
        !/(?:^|\n)#{1,6}\s/u.test(value) &&
        !/(?:^|\n)\s*(?:[-*+] |\d+\. )/u.test(value) &&
        !/\*\*|```|\[[^\]]+\]\([^)]+\)/u.test(value),
      "delivery uses plain iMessage text instead of Markdown"
    )
  );
}
