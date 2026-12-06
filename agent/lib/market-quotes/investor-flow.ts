import type { z } from "zod";
import {
  institutionGroups,
  type availableInvestorFlow,
} from "@shared/market-data/investor-flow";
import { investorGroup } from "@shared/telegram-chart/investor-flow";

export {
  availableInvestorFlow,
  emptyInvestorFlow,
  investorFlowInput,
  readInvestorFlow,
} from "@shared/market-data/investor-flow";

function sumVolumes(
  volumes: (
    | z.output<typeof availableInvestorFlow>["records"][number]["foreigner"]
    | null
  )[]
) {
  let buy = 0n;
  let sell = 0n;
  let net = 0n;
  let reportedDays = 0;
  for (const row of volumes) {
    if (!row) continue;
    buy += BigInt(row.buyVolume);
    sell += BigInt(row.sellVolume);
    net += BigInt(row.netBuyVolume);
    reportedDays++;
  }
  return {
    reportedDays,
    buyVolume: reportedDays ? buy.toString() : null,
    sellVolume: reportedDays ? sell.toString() : null,
    netBuyVolume: reportedDays ? net.toString() : null,
  };
}

export function investorFlowEvidence({
  records,
  ...range
}: z.output<typeof availableInvestorFlow>) {
  const sampleLimited = records.length > 5;
  return {
    ...range,
    count: records.length,
    firstDate: records[0]?.date ?? null,
    lastDate: records.at(-1)?.date ?? null,
    provisionalDays: records.filter(
      ({ publication }) => publication === "provisional"
    ).length,
    partialDays: records.filter(({ publication }) => publication === "partial")
      .length,
    totals: Object.fromEntries(
      investorGroup.options.map((group) => [
        group,
        sumVolumes(records.map((row) => row[group])),
      ])
    ),
    institutionBreakdownTotals: Object.fromEntries(
      institutionGroups.map((group) => [
        group,
        sumVolumes(
          records.map((row) => row.institution.breakdown?.[group] ?? null)
        ),
      ])
    ),
    sampleLimited,
    records: sampleLimited
      ? [...records.slice(0, 1), ...records.slice(-4)]
      : records,
  };
}
