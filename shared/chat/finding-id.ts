import { z } from "zod";

export const reviewFindingIdPrefix = "review:";
export const chartFindingIdPrefix = "chart:";
export const watchFindingIdPrefix = "watch:";

// Existing filing messages use a bare UUID. Review and chart receipts each have their own IDs.
export const publishedFindingIdSchema = z.union([
  z.uuid(),
  z.templateLiteral([reviewFindingIdPrefix, z.uuid()]),
  z.templateLiteral([chartFindingIdPrefix, z.uuid()]),
  z.templateLiteral([watchFindingIdPrefix, z.uuid()]),
]);
