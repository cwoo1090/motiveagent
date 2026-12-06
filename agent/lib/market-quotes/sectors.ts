import { z } from "zod";
import {
  sectorPerformancePeriod,
  sectorPerformanceSourceUrl,
} from "@shared/telegram-chart/contract";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import { readToss } from "@shared/market-data/toss";

const marketCountry = z.enum(["KR", "US"]);
const lookup = z.string().trim().min(1).max(100);
export const sectorPerformanceInput = z
  .strictObject({
    market: marketCountry,
    period: sectorPerformancePeriod,
    stock: lookup
      .optional()
      .describe("Stock ticker or company name for membership verification."),
    sector: lookup
      .optional()
      .describe("User-selected sector name or provider sector ID."),
  })
  .refine(({ stock, sector }) => Boolean(stock ?? sector));

const sectorId = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/u);
const sector = z.object({
  sectorId,
  name: z.string().min(1),
  depth: z.int().min(0).max(2),
  parentSectorId: sectorId.nullable(),
});
type Sector = z.output<typeof sector>;
type Market = z.output<typeof marketCountry>;

const taxonomy = z.object({ result: z.object({ sectors: z.array(sector) }) });
const constituents = z.object({
  result: z.object({
    stocks: z.array(z.object({ symbol: z.string().min(1) })),
  }),
});
const detail = z.object({
  result: sector.extend({
    performance: z.object({
      changeRates: z.array(
        z.object({
          duration: sectorPerformancePeriod,
          changeRate: z
            .string()
            .max(30)
            .regex(/^-?\d+(?:\.\d+)?$/u)
            .nullable(),
        })
      ),
    }),
  }),
});

const stockIdentity = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  market: marketCountry,
});

// Chart attachments may reuse this receipt. A populated stock records a verified
// constituent; an explicitly named sector by itself has no stock association.
export const availableSectorPerformance = z
  .object({
    status: z.literal("available"),
    sector,
    stock: stockIdentity.nullable(),
    market: marketCountry,
    period: sectorPerformancePeriod,
    changePercent: z.number(),
    asOf: z.null(),
    fetchedAt: z.iso.datetime({ offset: true }),
    source: z.object({ title: z.literal("토스증권"), url: z.url() }),
  })
  .refine(
    (row) =>
      (!row.stock || row.stock.market === row.market) &&
      row.source.url ===
        sectorPerformanceSourceUrl(row.sector.sectorId, row.market)
  );

interface Reference<T> {
  expiresAt: number;
  value: Promise<T>;
}
const catalogs = new Map<string, Reference<Sector[]>>();
const memberships = new Map<string, Reference<Set<string>>>();
const referenceTtl = 24 * 60 * 60 * 1000;

// Coalesce simultaneous reference lookups. Each caller has its own deadline;
// a cancelled chat cannot interrupt another chat's shared membership request.
function reference<T>(
  cache: Map<string, Reference<T>>,
  key: string,
  load: (signal: AbortSignal) => Promise<T>
) {
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = load(AbortSignal.timeout(4_000)).catch(() => {
    cache.delete(key);
    throw new Error("Sector reference data unavailable.");
  });
  cache.set(key, { expiresAt: Date.now() + referenceTtl, value });
  return value;
}

function readCatalog() {
  return reference(catalogs, "all", async (signal) => {
    const {
      result: { sectors },
    } = await readToss("sectors", new URLSearchParams(), taxonomy, signal);
    const byId = new Map(sectors.map((entry) => [entry.sectorId, entry]));
    if (
      byId.size !== sectors.length ||
      sectors.some((entry) =>
        entry.parentSectorId === null
          ? entry.depth !== 0
          : byId.get(entry.parentSectorId)?.depth !== entry.depth - 1
      )
    )
      throw new Error("Invalid sector hierarchy.");
    return sectors;
  });
}

function readMembers(entry: Sector, market: Market) {
  return reference(
    memberships,
    `${market}/${entry.sectorId}`,
    async (signal) => {
      const { result } = await readToss(
        `sectors/${entry.sectorId}/stocks`,
        new URLSearchParams({ marketCountry: market }),
        constituents,
        signal
      );
      return new Set(result.stocks.map((stock) => stock.symbol));
    }
  );
}

function normalizeName(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function chooseSector(candidates: Sector[], complete: boolean) {
  return {
    status: "choose_sector",
    candidates: candidates.slice(0, 10),
    candidateCount: candidates.length,
    complete,
    question:
      "어느 업종을 기준으로 비교할까요? 업종명이나 업종 ID를 알려주세요.",
  } as const;
}

function resolveSector(catalog: Sector[], query: string) {
  const byId = catalog.find((entry) => entry.sectorId === query);
  if (byId) return { status: "resolved", sector: byId } as const;
  const term = normalizeName(query);
  const exact = catalog.filter((entry) => normalizeName(entry.name) === term);
  if (exact.length === 1 && exact[0])
    return { status: "resolved", sector: exact[0] } as const;
  const matches = exact.length
    ? exact
    : catalog.filter(
        (entry) => term.length > 0 && normalizeName(entry.name).includes(term)
      );
  if (matches.length) return chooseSector(matches, true);
  return {
    status: "sector_not_found",
    query,
    question: "비교할 업종의 다른 이름이나 업종 ID를 알려주세요.",
  } as const;
}

async function discoverMembership(
  catalog: Sector[],
  stock: z.output<typeof stockIdentity>,
  signal: AbortSignal
) {
  const pending = catalog.filter((entry) => entry.parentSectorId === null);
  const verified: Sector[] = [];
  // The provider's sector stock lists include all descendants. Probe matching
  // branches first and prune negative parents. Cap cold reads as well as parallelism.
  let remainingReads = 20;
  const stopAt = Date.now() + 7_000;
  while (pending.length && Date.now() < stopAt) {
    signal.throwIfAborted();
    const batch: Sector[] = [];
    for (const entry of pending.slice(0, 2)) {
      const cached = memberships.get(`${stock.market}/${entry.sectorId}`);
      if (!cached || cached.expiresAt <= Date.now()) {
        if (remainingReads === 0) break;
        remainingReads -= 1;
      }
      batch.push(entry);
    }
    if (!batch.length) break;
    pending.splice(0, batch.length);
    // The next batch depends on the verified parent memberships.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const members = await Promise.all(
      batch.map((entry) => readMembers(entry, stock.market))
    );
    const matches = batch.filter((_entry, index) =>
      members[index]?.has(stock.symbol)
    );
    verified.push(...matches);
    const parents = new Set(matches.map((entry) => entry.sectorId));
    pending.unshift(
      ...catalog.filter(
        (entry) =>
          entry.parentSectorId !== null && parents.has(entry.parentSectorId)
      )
    );
  }
  const complete = pending.length === 0;
  const parentIds = new Set(verified.map((entry) => entry.parentSectorId));
  const specific = verified.filter((entry) => !parentIds.has(entry.sectorId));
  if (complete && specific.length === 1 && specific[0]) {
    return { status: "resolved", sector: specific[0] } as const;
  }
  if (complete && !specific.length) {
    return {
      status: "no_membership",
      stock,
      question:
        "이 종목에 연결된 보통주 업종을 찾지 못했어요. 비교할 업종을 지정해 주세요.",
    } as const;
  }
  return { ...chooseSector(specific, complete), stock };
}

async function lookupPerformance(
  input: z.output<typeof sectorPerformanceInput>,
  signal: AbortSignal
) {
  const { market, period } = input;
  let stock: z.output<typeof stockIdentity> | null = null;
  if (input.stock) {
    const instrument = resolveMarketInstrument(input.stock);
    if (instrument.status !== "resolved")
      return { ...instrument, target: "stock" } as const;
    if (instrument.market !== market || instrument.unit === "POINTS") {
      return {
        status: "unsupported_stock",
        symbol: instrument.symbol,
        market: instrument.market,
      } as const;
    }
    stock = { symbol: instrument.symbol, name: instrument.name, market };
  }
  const catalog = await readCatalog();
  signal.throwIfAborted();
  const match = input.sector
    ? resolveSector(catalog, input.sector)
    : stock
      ? await discoverMembership(catalog, stock, signal)
      : chooseSector([], false);
  if (match.status !== "resolved") return match;
  const selected = match.sector;
  if (
    stock &&
    input.sector &&
    !(await readMembers(selected, market)).has(stock.symbol)
  ) {
    return { status: "not_a_member", sector: selected, stock, market } as const;
  }
  signal.throwIfAborted();
  const { result } = await readToss(
    `sectors/${selected.sectorId}`,
    new URLSearchParams({ marketCountry: market }),
    detail,
    signal
  );
  if (result.sectorId !== selected.sectorId)
    return { status: "unavailable" } as const;
  const row = result.performance.changeRates.find(
    (entry) => entry.duration === period
  );
  if (!row) return { status: "unavailable" } as const;
  const evidence = {
    sector: sector.parse(result),
    stock,
    market,
    period,
    asOf: null, // Toss provides the native trading period but no baseline or closing timestamp.
    fetchedAt: new Date().toISOString(),
    source: {
      title: "토스증권",
      url: sectorPerformanceSourceUrl(selected.sectorId, market),
    },
  } as const;
  if (row.changeRate === null)
    return { status: "no_data", ...evidence } as const;
  // Shift the provider's decimal ratio by two decimal places in a single conversion.
  return availableSectorPerformance.parse({
    status: "available",
    ...evidence,
    changePercent: Number(`${row.changeRate}e2`),
  });
}

export async function readSectorPerformance(
  input: z.output<typeof sectorPerformanceInput>,
  abortSignal: AbortSignal
) {
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(12_000)]);
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => {
    cancelled.reject(new Error("Sector lookup cancelled."));
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([
      lookupPerformance(input, signal),
      cancelled.promise,
    ]);
  } catch {
    return { status: "unavailable" } as const;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
