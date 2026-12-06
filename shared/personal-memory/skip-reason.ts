import { z } from "zod";

// The model emits only the short suffix. The processor supplies the origin.
export const modelSkipReasons = [
  "price_lookup",
  "unclear_context",
  "routine_request",
  "acknowledgment",
  "already_covered",
  "insufficient_evidence",
] as const;

const codeReasons = [
  "code.duplicate",
  "code.insufficient_evidence",
  "code.ineligible_profile",
  "code.unavailable_target",
  "code.retention_request",
  "code.no_change",
] as const;

export const memorySkipReasonSchema = z.enum([
  ...modelSkipReasons.map((reason) => `model.${reason}` as const),
  ...codeReasons,
]);
export type MemorySkipReason = z.infer<typeof memorySkipReasonSchema>;
