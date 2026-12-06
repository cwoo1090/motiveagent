import { z } from "zod";
import type { ReviewResearchResult } from "./review-research";

const statement = z.string().trim().min(1).max(600);
const originSchema = z.strictObject({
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
    origin: originSchema,
    reason: statement,
    question: statement,
    method: statement,
    stopCondition: statement,
    // Earlier private proposals remain readable. Only new, staged checks
    // are eligible to run autonomously.
    checkPlan: personalReviewCheckPlanSchema.optional(),
    // During admission these are resolved against the frozen review input and
    // stored with their revisions in the run's evidence references.
    supportingMemory: z
      .strictObject({
        notes: z.array(z.string().min(1)),
        dreams: z.array(z.string().min(1)),
      })
      .optional(),
  }),
  z.strictObject({
    action: z.literal("wait"),
    origin: originSchema.nullable(),
    reason: statement,
    condition: statement,
  }),
  z.strictObject({
    action: z.literal("close"),
    question: statement.optional(),
    origin: originSchema,
    reason: statement,
  }),
]);
export type PersonalReviewDecision = z.infer<
  typeof personalReviewDecisionSchema
>;

// All collections belong to one authenticated memory scope. Only the supplied
// delivered turns may anchor a proposal. Their timestamps give the chronology.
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
    origin: z.infer<typeof originSchema>;
    question: string;
    method: string;
    checkPlan?: PersonalReviewCheckPlan;
    result: ReviewResearchResult;
  }[];
}

export const personalReviewPromptLimit = 64_000;

export function personalReviewPrompt(
  {
    turns,
    notes,
    dreams,
    findings,
    previous,
    research = [],
  }: PersonalReviewContext,
  now: Date
) {
  const sessions = [...new Set(turns.map((turn) => turn.sessionId))];
  const prior = previous.map(({ origin, ...decision }) =>
    Object.assign(decision, {
      unstaged: decision.action === "investigate" && !decision.checkPlan,
      turn: origin
        ? turns.findIndex(
            (turn) =>
              turn.sessionId === origin.sessionId &&
              turn.turnId === origin.turnId
          )
        : null,
    })
  );
  return JSON.stringify({
    now: now.toISOString(),
    turns: turns.map(({ sessionId, deliveredAt, question, answers }) => ({
      conversation: sessions.indexOf(sessionId),
      deliveredAt,
      question,
      answers,
    })),
    findings: findings.map(({ sessionId, deliveredAt, text }) => ({
      conversation: sessions.indexOf(sessionId),
      deliveredAt,
      text,
    })),
    notes: notes.map(({ kind, title, body }) => ({ kind, title, body })),
    dreams: dreams.map(({ openQuestion }) => openQuestion),
    previous: prior,
    privateResearch: research.map(({ origin, question, method, result }) => ({
      turn: turns.findIndex(
        (turn) =>
          turn.sessionId === origin.sessionId && turn.turnId === origin.turnId
      ),
      question,
      method,
      status: result.status,
      summary: result.summary,
      limitation: result.limitation,
    })),
  });
}
