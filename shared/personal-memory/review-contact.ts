import { z } from "zod";
import { publicPageUrl } from "./retention";

const reason = z.string().trim().min(1).max(500);
const origin = z.strictObject({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
});

// A draft has a private destination and evidence but no delivery receipt.
export const reviewContactDecisionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("send_now"),
    reason,
    draft: origin.extend({
      text: z.string().trim().min(1).max(700),
      sourceUrls: z
        .array(
          z
            .url()
            .max(2_048)
            .refine((url) => publicPageUrl(url) === url)
        )
        .min(1)
        .max(2),
    }),
    timing: origin.extend({ userQuote: z.string().trim().min(1).max(400) }),
    evidence: z.strictObject({
      stepIndex: z.int().nonnegative(),
      quote: z.string().trim().min(1).max(4_000),
    }),
  }),
  z.strictObject({
    action: z.enum(["use_on_return", "close"]),
    reason,
    draft: z.null(),
    timing: z.null(),
    evidence: z.null(),
  }),
]);

export type ReviewContactDecision = z.infer<typeof reviewContactDecisionSchema>;
