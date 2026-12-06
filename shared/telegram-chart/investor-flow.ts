import { z } from "zod";

export const investorFlowSource = {
  title: "토스증권",
  url: "https://openapi.tossinvest.com/openapi-docs/latest/api-reference/Apis/StockInfoApi.md#getStockInvestorTrading",
} as const;

export const flowPublication = z.enum(["reported", "provisional", "partial"]);
export const investorGroup = z.enum([
  "foreigner",
  "institution",
  "individual",
  "otherCorporation",
]);
const netShares = z.int().nullable();
export const investorFlowRow = z.object({
  date: z.iso.date(),
  updatedAt: z.iso.datetime({ offset: true }),
  publication: flowPublication,
  foreigner: netShares,
  institution: netShares,
  individual: netShares,
  otherCorporation: netShares,
});
export const investorFlowLayer = z.object({
  unit: z.literal("shares"),
  investors: z
    .array(investorGroup)
    .min(1)
    .max(4)
    .refine((groups) => new Set(groups).size === groups.length),
  complete: z.boolean(),
  source: z.object({
    title: z.literal(investorFlowSource.title),
    url: z.literal(investorFlowSource.url),
  }),
  rows: z.array(investorFlowRow).min(1).max(2400),
});
