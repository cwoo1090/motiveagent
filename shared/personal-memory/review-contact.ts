import { z } from "zod";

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
            .string()
            .regex(
              /^https:\/\/dart\.fss\.or\.kr\/dsaf001\/main\.do\?rcpNo=\d{14}$/u
            )
        )
        .min(1)
        .max(2),
    }),
    timing: origin.extend({ userQuote: z.string().trim().min(1).max(400) }),
    evidence: z.strictObject({
      stepIndex: z.int().min(0).max(1),
      quote: z.string().trim().min(1).max(600),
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
