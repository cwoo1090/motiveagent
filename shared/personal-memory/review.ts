import { z } from "zod";
import type { ReviewResearchResult } from "./review-research";

const statement = z.string().trim().min(1).max(600);
const origin = z.strictObject({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
});

export const personalReviewCheckPlanSchema = z.strictObject({
  firstComparison: statement,
  stopWhen: statement,
  followUp: z
    .strictObject({
      when: statement,
      check: statement,
      kind: z.enum([
        "cash_bridge_if_conversion_falls",
        "cash_bridge_if_profit_rises_while_cash_falls",
        "pricing_if_price_rises_and_volume_falls",
        "other",
      ]),
    })
    .nullable(),
  unavailableWhen: statement,
  kind: z.enum(["cash_conversion", "pricing_power", "other"]),
  cashMeasure: z
    .enum(["growth_direction", "conversion_ratio"])
    .nullable()
    .optional(),
  stopRule: z
    .enum([
      "cash_and_profit_grew",
      "cash_conversion_stable_or_higher",
      "price_up_volume_stable_or_higher",
      "comparison_observed",
    ])
    .nullable()
    .optional(),
  pricingScope: z.string().trim().min(1).max(100).nullable().optional(),
  issuer: z.string().trim().min(1).max(100).nullable(),
  period: z.string().trim().min(1).max(80).nullable(),
  userExcerpt: statement,
  answerExcerpt: statement,
});
export type PersonalReviewCheckPlan = z.infer<
  typeof personalReviewCheckPlanSchema
>;

export const personalReviewDecisionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("investigate"),
    origin,
    reason: statement,
    question: statement,
    method: statement,
    stopCondition: statement,
    // Earlier private proposals remain readable. Only new, staged checks
    // are eligible to run autonomously.
    checkPlan: personalReviewCheckPlanSchema.optional(),
  }),
  z.strictObject({
    action: z.literal("wait"),
    origin: origin.nullable(),
    reason: statement,
    condition: statement,
  }),
  z.strictObject({
    action: z.literal("close"),
    origin,
    reason: statement,
  }),
]);
export type PersonalReviewDecision = z.infer<
  typeof personalReviewDecisionSchema
>;

// All collections belong to one authenticated memory scope. Turns and past
// decisions are newest first. Only these delivered turns may anchor a proposal.
export interface PersonalReviewContext {
  turns: {
    sessionId: string;
    turnId: string;
    originMessageIds: string[];
    question: string;
    answers: string[];
    deliveredAt: string;
  }[];
  notes: {
    id: string;
    revision: number;
    kind: "research" | "profile";
    title: string;
    body: string;
  }[];
  dreams: { id: string; revision: number; openQuestion: string }[];
  findings: {
    id: string;
    sessionId: string;
    text: string;
    deliveredAt: string;
  }[];
  previous: PersonalReviewDecision[];
  research?: {
    origin: z.infer<typeof origin>;
    question: string;
    method: string;
    checkPlan?: PersonalReviewCheckPlan;
    result: ReviewResearchResult;
  }[];
}
