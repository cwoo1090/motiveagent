import { z } from "zod";
import { isoDateInput } from "./iso-date.ts";
import {
  flowPublication,
  investorFlowSource,
} from "@shared/telegram-chart/investor-flow";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import { marketDate, readToss } from "./toss";

const dayInMs = 86_400_000;
const maxDays = 366;
const pageSize = 100;

export const investorFlowInput = z.strictObject({
  query: z.string().trim().min(1).max(100),
  from: isoDateInput.optional(),
  through: isoDateInput.optional(),
});

const krSymbol = z.string().regex(/^[A-Z0-9]{6}$/u);
const quantity = z.string().max(30).regex(/^\d+$/u);
const netQuantity = z
  .string()
  .max(30)
  .regex(/^[+-]?\d+$/u);
const rate = z
  .string()
  .max(30)
  .regex(/^\d+(?:\.\d+)?$/u);
const volume = z.object({
  buyVolume: quantity,
  sellVolume: quantity,
  netBuyVolume: netQuantity,
});
const breakdown = z.object({
  financialInvestment: volume,
  insurance: volume,
  trust: volume,
  privateEquityFund: volume,
  bank: volume,
  otherFinancialInstitution: volume,
  pensionFund: volume,
});
export const institutionGroups = breakdown.keyof().options;
const record = z.object({
  date: z.iso.date(),
  updatedAt: z.iso.datetime({ offset: true }),
  individual: volume.nullable().default(null),
  foreigner: volume,
  institution: volume.extend({ breakdown: breakdown.nullable().default(null) }),
  otherCorporation: volume.nullable().default(null),
  foreignerHolding: z
    .object({
      holdingQuantity: quantity,
      limitQuantity: quantity,
      holdingRate: rate,
    })
    .nullable()
    .default(null),
  cfd: z
    .object({
      buyBalanceQuantity: quantity,
      buyBalanceRate: rate,
      sellBalanceQuantity: quantity,
      sellBalanceRate: rate,
    })
    .nullable()
    .default(null),
});
const page = z.object({
  result: z.object({
    records: z.array(record).max(pageSize),
    nextUntil: z.iso.date().nullish(),
  }),
});

const investorFlowRange = z
  .object({
    symbol: krSymbol,
    name: z.string().min(1),
    market: z.literal("KR"),
    unit: z.literal("shares"),
    timeZone: z.literal("Asia/Seoul"),
    from: z.iso.date(),
    through: z.iso.date(),
  })
  .refine(
    ({ from, through }) =>
      from <= through &&
      Date.parse(through) - Date.parse(from) < maxDays * dayInMs
  );

export const emptyInvestorFlow = investorFlowRange.safeExtend({
  status: z.literal("no_data"),
});
const datedRecord = record.extend({ publication: flowPublication });
export const availableInvestorFlow = investorFlowRange
  .safeExtend({
    status: z.literal("available"),
    complete: z.boolean(),
    records: z.array(datedRecord).min(1).max(maxDays),
    source: z.object({
      title: z.literal(investorFlowSource.title),
      url: z.literal(investorFlowSource.url),
    }),
  })
  .refine(({ from, through, records }) =>
    records.every(
      ({ date }, index) =>
        date >= from &&
        date <= through &&
        date > (records[index - 1]?.date ?? "")
    )
  );

function flowPublicationAt(row: z.output<typeof record>, today: string) {
  if (row.individual && row.otherCorporation && row.institution.breakdown)
    return "reported";
  if (
    row.date === today &&
    !row.individual &&
    !row.otherCorporation &&
    !row.institution.breakdown
  )
    return "provisional";
  return "partial";
}

export function defaultInvestorFlowDates(
  through = marketDate("KR", new Date())
) {
  return {
    from: new Date(Date.parse(through) - 29 * dayInMs)
      .toISOString()
      .slice(0, 10),
    through,
  };
}

export async function readInvestorFlow(
  input: z.input<typeof investorFlowInput>,
  abortSignal: AbortSignal
) {
  const validated = investorFlowInput.safeParse(input);
  if (!validated.success) return { status: "invalid_request" } as const;
  const instrument = resolveMarketInstrument(validated.data.query);
  if (instrument.status !== "resolved") return instrument;
  const { name, symbol } = instrument;
  if (
    instrument.market !== "KR" ||
    instrument.unit !== "KRW" ||
    !krSymbol.safeParse(symbol).success
  )
    return { status: "unsupported_instrument", symbol, name } as const;

  const today = marketDate("KR", new Date());
  const through = validated.data.through ?? today;
  const from = validated.data.from ?? defaultInvestorFlowDates(through).from;
  const days = (Date.parse(through) - Date.parse(from)) / dayInMs + 1;
  if (
    days < 1 ||
    days > maxDays ||
    through > today ||
    !z.iso.date().safeParse(from).success
  )
    return {
      status: "invalid_range",
      maxCalendarDays: maxDays,
      latestDate: today,
    } as const;

  const range = {
    symbol,
    name,
    market: "KR",
    unit: "shares",
    timeZone: "Asia/Seoul",
    from,
    through,
  } as const;
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(12_000)]);
  const rows = new Map<string, z.output<typeof datedRecord>>();
  let complete = false;
  let until = through;
  // A full year needs at most four 100-record pages at normal page sizes.
  for (let i = 0; i < 6; i++) {
    try {
      const count = Math.min(
        pageSize,
        (Date.parse(until) - Date.parse(from)) / dayInMs + 1
      );
      // Each page needs the previous response's inclusive cursor.
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { result }: z.output<typeof page> = await readToss(
        `stocks/${symbol}/investor-trading`,
        new URLSearchParams({ count: String(count), until }),
        page,
        signal
      );
      for (const row of result.records) {
        if (row.date < from || row.date > until) continue;
        const existing = rows.get(row.date);
        if (
          !existing ||
          Date.parse(row.updatedAt) > Date.parse(existing.updatedAt)
        )
          rows.set(row.date, {
            ...row,
            publication: flowPublicationAt(row, today),
          });
      }
      if (
        !result.nextUntil ||
        result.nextUntil < from ||
        result.records.some((row) => row.date <= from)
      ) {
        complete = true;
        break;
      }
      if (result.nextUntil >= until) break;
      until = result.nextUntil;
    } catch {
      abortSignal.throwIfAborted();
      break;
    }
  }
  if (!rows.size)
    return { status: complete ? "no_data" : "unavailable", ...range } as const;
  return {
    status: "available",
    ...range,
    complete,
    records: [...rows.values()].toSorted((a, b) =>
      a.date.localeCompare(b.date)
    ),
    source: investorFlowSource,
  } satisfies z.output<typeof availableInvestorFlow>;
}

function netShares(netBuyVolume: string | undefined) {
  if (netBuyVolume === undefined) return null;
  const shares = Number(netBuyVolume);
  return Number.isSafeInteger(shares) ? shares : null;
}

export function chartFlowRow(
  row: z.output<typeof availableInvestorFlow>["records"][number]
) {
  return {
    date: row.date,
    updatedAt: row.updatedAt,
    publication: row.publication,
    individual: netShares(row.individual?.netBuyVolume),
    foreigner: netShares(row.foreigner.netBuyVolume),
    institution: netShares(row.institution.netBuyVolume),
    otherCorporation: netShares(row.otherCorporation?.netBuyVolume),
  };
}
