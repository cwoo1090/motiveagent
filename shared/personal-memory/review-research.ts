import { z } from "zod";
import { mayRetainWebChatText, publicPageUrl } from "./retention";

const cashBridgeAccounts = [
  { account: "receivables", name: /채권|receivabl/iu },
  { account: "inventory", name: /재고|inventor/iu },
  { account: "payables", name: /채무|payabl/iu },
] as const;

// The same account set selects filing rows and identifies equivalent follow-ups.
export function cashBridgeFocus(check: string) {
  return cashBridgeAccounts
    .filter(({ name }) => name.test(check))
    .map(({ account }) => account);
}

const period = z.enum(["annual", "half", "q1", "q3"]);
const shortText = z.string().trim().min(1).max(600);
const source = z
  .strictObject({
    issuer: shortText,
    corpCode: z.string().regex(/^\d{8}$/u),
    receiptId: z.string().regex(/^\d{14}$/u),
    url: z.httpUrl(),
    fiscalYear: z.number().int(),
    period,
    periodLabel: shortText,
    previousPeriodLabel: shortText,
    filingDate: z.iso.date(),
    retrievedAt: z.iso.datetime({ offset: true }),
  })
  .refine(
    (s) =>
      s.url === `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${s.receiptId}`
  );
export type ReviewFilingSource = z.infer<typeof source>;

const step = z.strictObject({
  tool: z.enum(["filing_comparison", "cash_flow_bridge"]),
  input: z.strictObject({
    company: shortText,
    fiscalYear: z.number().int(),
    period,
    kind: z.enum(["cash_conversion", "pricing_power"]),
    cashMeasure: z.enum(["growth_direction", "conversion_ratio"]).nullable(),
    pricingScope: shortText.nullable(),
    focus: z.enum(["receivables", "inventory", "payables"]).optional(),
    asOf: z.iso.datetime({ offset: true }),
    receiptId: z
      .string()
      .regex(/^\d{14}$/u)
      .optional(),
  }),
  source: source.nullable(),
  excerpts: z.array(z.string().min(1).max(4_000)).max(20),
  values: z
    .array(
      z.strictObject({
        label: shortText,
        unit: shortText,
        current: shortText,
        previous: shortText,
      })
    )
    .max(4),
  calculation: shortText.nullable(),
  observation: z.string().trim().min(1).max(2_000),
});
export type ReviewResearchStep = z.infer<typeof step>;

const publicSourceStep = z.strictObject({
  tool: z.literal("public_source_read"),
  source: z.strictObject({
    url: z
      .url()
      .max(2_048)
      .refine((url) => publicPageUrl(url) === url),
    retrievedAt: z.iso.datetime({ offset: true }),
  }),
  excerpts: z
    .array(z.string().trim().min(1).max(4_000).refine(mayRetainWebChatText))
    .min(1)
    .max(7),
  values: z.tuple([]),
  calculation: z.null(),
  observation: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .refine(mayRetainWebChatText)
    .optional(),
});

export const reviewResearchResultSchema = z
  .strictObject({
    method: z.literal("public_research").optional(),
    status: z.enum(["completed", "held"]),
    summary: z.string().trim().min(1).max(2_000),
    limitation: z.string().trim().min(1).max(1_200),
    baseline: z.strictObject({
      sessionId: z.string().min(1),
      turnId: z.string().min(1),
      answerExcerpt: shortText,
    }),
    steps: z.array(z.union([step, publicSourceStep])),
  })
  .refine((r) =>
    r.method === "public_research"
      ? r.steps.every((s) => s.tool === "public_source_read")
      : r.steps.length <= 2 &&
        (r.status === "held" ||
          (r.steps.length > 0 && r.steps.every(hasReviewEvidence)))
  );
export type ReviewResearchResult = z.infer<typeof reviewResearchResultSchema>;

export function hasReviewEvidence(
  s: z.infer<typeof step> | z.infer<typeof publicSourceStep>
) {
  if (s.tool === "public_source_read") return true;
  const filing = s.source;
  if (!filing) return false;
  return (
    filing.url ===
      `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${filing.receiptId}` &&
    s.values.length > 0
  );
}

export function reviewEvidencePassages(
  s: ReviewResearchResult["steps"][number]
) {
  return s.tool === "public_source_read"
    ? s.excerpts
    : [s.observation, ...s.excerpts];
}
