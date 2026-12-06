import { z } from "zod";
import { browserImageArtifactReferenceSchema } from "@shared/browser/artifact";
import { browserLoginHandoffSchema } from "@shared/browser/live-view";

// The workflow annotates only its result-recovery turn with this schema description.
export const browserReplyOnlyDescription =
  "Submit the browser outcome from the evidence already collected.";
export const maximumWorkerCompletionImages = 4;

export const browserDecisionSchema = z.object({
  id: z.uuid(),
  labels: z
    .array(z.string().trim().min(1).max(48))
    .min(2)
    .max(6)
    .refine((labels) => new Set(labels).size === labels.length),
});

export const browserInputRequestSchema = z.object({
  mode: z.enum([
    "details",
    "direct",
    "takeover",
    "external_authentication",
    "decision",
  ]),
  decision: browserDecisionSchema.optional(),
  instruction: z.string().trim().min(1).max(500),
  fields: z.array(z.string().trim().min(1).max(55)).max(8).optional(),
});

export const browserInputHandoffSchema = browserLoginHandoffSchema
  .extend(browserInputRequestSchema.shape)
  .extend({
    // Retained only to verify previously signed handoffs.
    previewId: z.uuid().optional(),
    previewFileId: z.uuid().optional(),
    expiresAt: z.number().int().positive(),
    signature: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .refine(
    (h) => (h.mode === "decision") === (h.decision !== undefined),
    "A decision handoff requires its bound choices."
  );

const completionRecordSchema = z.object({
  images: z
    .array(browserImageArtifactReferenceSchema)
    .max(maximumWorkerCompletionImages),
  status: z.enum([
    "success",
    "failure",
    "awaiting_login",
    "awaiting_browser_input",
  ]),
  message: z.string().trim().min(1),
  userFacingBlocker: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/[가-힣]/u)
    .optional()
    .describe(
      "For a failure, write one short user-facing Korean explanation of the attempted step and what prevented progress. Include only verified observations. Omit personal values, URLs, technical logs and internal identifiers."
    ),
  loginHandoff: browserLoginHandoffSchema.optional(),
  browserInput: browserInputHandoffSchema.optional(),
});

export const taskCompletionSchema = completionRecordSchema.refine(
  ({ status, loginHandoff, browserInput, images }) => {
    if (status === "awaiting_login")
      return loginHandoff !== undefined && !browserInput && images.length === 0;
    if (status === "awaiting_browser_input")
      return browserInput !== undefined && !loginHandoff && images.length === 0;
    return !loginHandoff && !browserInput;
  },
  "A browser handoff requires the corresponding payload and no images."
);

const historicalTaskCompletionSchema = completionRecordSchema
  .omit({ images: true, loginHandoff: true, browserInput: true })
  .extend({ status: z.enum(["success", "failure"]) });

export const taskCompletionOutputSchema = z.preprocess(
  (input) => {
    const text = z.string().safeParse(input);
    if (!text.success) return input;
    try {
      const parsed = z.json().safeParse(JSON.parse(text.data));
      return parsed.success ? parsed.data : input;
    } catch {
      return input;
    }
  },
  z.union([
    taskCompletionSchema,
    historicalTaskCompletionSchema.transform((value) => ({
      ...value,
      images: [],
    })),
  ])
);
