import { z } from "zod";

const question = z.string().trim().min(1).max(160);
export const evidenceQuestionsSchema = z.array(question).min(1).max(4);

// Indices refer to the returned source excerpts. The question is caller
// context, so it must never itself be used as a source passage.
export const questionMatchesSchema = z
  .array(
    z.strictObject({
      question,
      passageIndexes: z.array(z.number().int().min(0).max(3)).max(4),
      missingTerms: z.array(z.string().min(1).max(160)).max(4).optional(),
    })
  )
  .min(1)
  .max(4);
