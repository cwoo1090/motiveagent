import { z } from "zod";

// One entry per visible prompt so an informational overlay cannot stand in
// for a separate, unresolved decision on the same screen.
export const dialogReview = z
  .array(
    z.object({
      excerpt: z
        .string()
        .trim()
        .min(1)
        .max(180)
        .describe(
          "Short exact public title or explanatory text from this dialog. Omit personal values."
        ),
      effect: z.enum([
        "dismiss_information",
        "assigned_step",
        "explicit_user_choice",
      ]),
      basis: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .describe(
          "What acting would do. For explicit_user_choice, identify the user's specific choice; omit personal values."
        ),
    })
  )
  .min(1)
  .max(12)
  .describe(
    "Before acting with visible dialogs, account for each current prompt. Dismiss feature tips with no further effect, or use assigned_step for an authorized form action, including consent required for the requested service. Leave optional opt-ins off. A separate account, access, security, sharing, cost or terms decision outside the assignment needs a direct user_decision handoff while it is open, including when a Later or Close option is available. Use explicit_user_choice only for an outcome the user already specified."
  );

export type DialogReview = z.infer<typeof dialogReview>;
