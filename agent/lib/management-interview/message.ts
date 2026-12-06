import { z } from "zod";
import { interactiveSendMessageInputSchema } from "@shared/chat/message-delivery";
import {
  checkInterviewMessage,
  containsInterviewExcerpt,
  type interviewReceipt,
} from "./reply";

export const supportedReading = z.object({
  evidence: z
    .array(z.string().trim().min(1))
    .min(1)
    .describe(
      "First select the short verbatim clause(s) from receipt.references that establish the distinction you will explain. Include the qualifying context. These excerpts are checked but are not displayed."
    ),
  text: z
    .string()
    .trim()
    .min(1)
    .describe(
      "In the executive's voice, tell the shareholder what that specific evidence lets them understand beyond the direct answer. Explain its practical consequence or the limit it places on a conclusion. Every assertion here must follow from the selected clauses. This paragraph is displayed."
    ),
});
const requestedFormat = z.object({
  requestedFormat: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Only for an explicit request to give bare facts or omit interpretation. Quote the user's exact format restriction."
    ),
});
const substantivePerspective = z.union([supportedReading, requestedFormat]);
const perspective = z
  .union([
    supportedReading,
    requestedFormat,
    z.enum(["fact_only", "insufficient_evidence"]),
  ])
  .describe(
    "Supply a grounded interpretation when it helps answer the question. Use fact_only for a simple lookup, and insufficient_evidence when the material is too thin."
  );

const interviewMessageSchema = interactiveSendMessageInputSchema.safeExtend({
  kind: z.literal("message").default("message"),
  purpose: z.literal("final").default("final"),
  perspective,
  followUp: interactiveSendMessageInputSchema.shape.followUp
    .unwrap()
    .describe(
      "Offer to examine a specific unresolved point raised by the interpretation. Say what you could explain next. This question is delivered after the sources. Use null for a bare fact, a clarification, or when the user wants no question."
    ),
});

const substantiveInterviewSchema = interviewMessageSchema.safeExtend({
  perspective: substantivePerspective,
});

export function interviewMessageSchemaFor(
  receipt: z.infer<typeof interviewReceipt>
) {
  const passages = new Set(receipt.references?.map((source) => source.excerpt));
  return passages.size > 1
    ? substantiveInterviewSchema
    : interviewMessageSchema;
}

const sentences = new Intl.Segmenter("ko", { granularity: "sentence" });

export function composeInterviewMessage(
  receipt: z.infer<typeof interviewReceipt>,
  input: z.infer<typeof interviewMessageSchema>,
  userText: readonly string[]
) {
  const parts = [...(input.bubbles ?? [input.text ?? ""])];
  let question = input.followUp;
  // Models sometimes append their invitation to a formatted paragraph or give
  // it its own body bubble. Move it before inserting the interpretation and links.
  const last = parts.at(-1)?.trimEnd() ?? "";
  const tail =
    question && last.endsWith(question)
      ? { segment: question, index: last.length - question.length }
      : /[?？]$/u.test(last)
        ? sentences.segment(last).containing(last.length - 1)
        : undefined;
  if (!input.singleMessage && tail && (tail.index > 0 || parts.length > 1)) {
    const trailing = tail.segment.trim();
    if (question && question !== trailing)
      throw new Error(
        "Keep one invitation in followUp and finish the answer body with its explanation."
      );
    question = trailing;
    parts.pop();
    const before = last.slice(0, tail.index).trimEnd();
    if (before) parts.push(before);
  }
  const reading = input.perspective;
  if (reading !== "fact_only" && reading !== "insufficient_evidence") {
    if ("requestedFormat" in reading) {
      if (!userText.some((text) => text.includes(reading.requestedFormat)))
        throw new Error(
          "The format restriction must come from the user's current request. Otherwise give a source-backed perspective."
        );
    } else {
      const sources = receipt.references ?? [];
      if (
        !reading.evidence.every((quote) =>
          sources.some(({ excerpt }) =>
            containsInterviewExcerpt(excerpt, quote)
          )
        )
      )
        throw new Error(
          "Choose supporting clauses verbatim from this interview's references before explaining their implication."
        );
      if (/[?？]$/u.test(reading.text))
        throw new Error(
          "Explain the interpretation as a statement and put the question in followUp."
        );
      if (!parts.some((part) => part.includes(reading.text))) {
        const answer = parts.pop();
        if (!answer?.trim())
          throw new Error(
            "Give the shareholder a direct answer before the interpretation."
          );
        parts.push(answer.trimEnd() + "\n\n" + reading.text);
      }
    }
  }
  checkInterviewMessage(
    receipt,
    [...parts, question ?? ""],
    input.keySources ?? []
  );
  const content = parts.length === 1 ? { text: parts[0] } : { bubbles: parts };
  return { ...content, followUp: question };
}
