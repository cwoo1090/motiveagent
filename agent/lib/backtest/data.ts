import type { DynamicContext, ToolContext } from "eve/tools";
import { createHash } from "node:crypto";
import { z } from "zod";
import { privateTableFile } from "@agent/lib/chat-attachment-data";
import { readMarketCandles } from "@agent/lib/market-quotes/candles";
import { resolveAnalysisDatasets } from "@agent/lib/market-quotes/analysis-data";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import { marketDate } from "@shared/market-data/toss";
import { lastBarClosed } from "@shared/telegram-chart/studies";
import type { backtestView } from "@shared/backtest/result";
import type { backtestInput } from "./input";

const row = z.record(z.string(), z.json());
const bar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  volume: z.number().nonnegative(),
});
export const backtestJob = z.object({
  engineVersion: z.literal(1),
  dataDigest: z.string().regex(/^[a-f\d]{64}$/u),
  request: z.string(),
  symbols: z.array(z.string()).min(1),
  code: z.string(),
  parameters: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean()])
  ),
  feeBps: z.number(),
  from: z.iso.date(),
  through: z.iso.date(),
  history: z.record(z.string(), z.array(bar).min(2).max(1500)),
  events: z.array(
    z.object({ dataset: z.string(), visibleDate: z.iso.date(), row })
  ),
});

type NewRun = Extract<z.output<typeof backtestInput>, { kind: "new" }>;
function fail(message: string) {
  return { status: "error" as const, message };
}

const historicalRows = z.union([
  z.array(row).min(1),
  z
    .tuple([z.array(z.string()), z.array(z.json())])
    .rest(z.array(z.json()))
    .refine(
      ([header, ...body]) =>
        new Set(header).size === header.length &&
        body.every((cells) => cells.length === header.length)
    )
    .transform(([header, ...body]) =>
      body.map((cells) =>
        Object.fromEntries(
          header.map((name, index) => [name, cells[index] ?? null])
        )
      )
    ),
]);

export async function prepareBacktest(
  input: NewRun,
  context: DynamicContext,
  execution: ToolContext
) {
  const { from, through } = input;
  const historyFrom = input.historyFrom ?? from;
  if (historyFrom > from || from >= through)
    return fail(
      "Provide a valid simulation range and an optional earlier warm-up start."
    );
  const instruments = [];
  for (const query of input.instruments) {
    const match = resolveMarketInstrument(query);
    if (match.status !== "resolved" || match.unit === "POINTS")
      return fail(`Cannot identify a tradable stock or ETF for "${query}".`);
    instruments.push({ ...match, unit: match.unit });
  }
  const first = instruments[0];
  if (
    !first ||
    new Set(instruments.map(({ symbol }) => symbol)).size !==
      instruments.length ||
    instruments.some(
      ({ market, unit }) => market !== first.market || unit !== first.unit
    )
  )
    return fail(
      "Use distinct instruments in one market and currency for this run."
    );
  const { market, unit } = first;
  if (through >= marketDate(market, new Date()))
    return fail(
      "Use an end date before today's exchange date for completed daily bars."
    );

  const [priceReads, datasets, privateFile] = await Promise.all([
    Promise.all(
      instruments.map(({ symbol }) =>
        readMarketCandles(
          {
            query: symbol,
            interval: "1d",
            period: { kind: "dates", from: historyFrom, through },
          },
          execution.abortSignal
        )
      )
    ),
    input.datasets.length
      ? resolveAnalysisDatasets(
          context,
          input.datasets.map(({ id }) => id),
          execution.abortSignal,
          execution
        )
      : [],
    input.uploadedTable
      ? privateTableFile(input.uploadedTable.path, execution).catch(() => null)
      : undefined,
  ]);
  execution.abortSignal.throwIfAborted();
  if (!datasets)
    return fail(
      "Use verified dataset IDs from completed lookups in this turn."
    );
  if (privateFile === null)
    return fail("Use a readable CSV or TSV attached to this chat.");
  const history: z.output<typeof backtestJob>["history"] = {};
  const sources: z.output<typeof backtestView>["sources"] = [];
  let calendar: string[] | undefined;
  for (const [index, prices] of priceReads.entries()) {
    const symbol = instruments[index]?.symbol;
    if (
      !symbol ||
      prices.status !== "available" ||
      !prices.complete ||
      prices.symbol !== symbol ||
      prices.unit !== unit ||
      lastBarClosed(prices.lastAt, {
        interval: "1d",
        timeZone: prices.timeZone,
        observedAt: Date.parse(prices.observedAt),
      }) !== true
    )
      return fail(
        `Complete closed daily prices for ${symbol ?? "this instrument"} are unavailable for the requested dates.`
      );
    const parsed = z.array(bar).safeParse(
      prices.candles.map((candle) => ({
        date: marketDate(market, new Date(candle.at)),
        open: Number(candle.open),
        high: Number(candle.high),
        low: Number(candle.low),
        close: Number(candle.close),
        volume: Number(candle.volume),
      }))
    );
    if (!parsed.success)
      return fail(`Invalid historical prices for ${symbol}.`);
    const dates = parsed.data.map(({ date }) => date);
    if (
      dates.some(
        (date, i) =>
          date < historyFrom || date > through || date <= (dates[i - 1] ?? "")
      ) ||
      dates.filter((date) => date >= from).length < 2 ||
      (calendar &&
        (dates.length !== calendar.length ||
          dates.some((date, i) => date !== calendar?.[i])))
    )
      return fail(
        "Trading sessions are missing or differ between the supplied instruments."
      );
    calendar ??= dates;
    history[symbol] = parsed.data;
    sources.push(prices.source);
  }

  const events: z.output<typeof backtestJob>["events"] = [];
  const files = [
    ...datasets,
    ...(privateFile ? [{ ...privateFile, source: undefined }] : []),
  ];
  const specs = [
    ...input.datasets,
    ...(input.uploadedTable ? [input.uploadedTable] : []),
  ];
  if (new Set(specs.map(({ name }) => name)).size !== specs.length)
    return fail("Give each historical dataset a unique name.");
  for (const [index, file] of files.entries()) {
    const spec = specs[index];
    if (!spec) return fail("A requested dataset is missing.");
    const rows = historicalRows.safeParse(JSON.parse(file.content)).data;
    if (!rows)
      return fail(
        `"${spec.name}" is missing historical rows with a named availability column.`
      );
    const previousCount = events.length;
    for (const record of rows) {
      if (record.publication === "provisional") continue;
      const raw =
        record.publication && record.updatedAt
          ? record.updatedAt
          : record[spec.availableAt];
      const date = z.iso.date().safeParse(raw).data;
      const timestamp = z.iso.datetime({ offset: true }).safeParse(raw).data;
      if (!date && !timestamp)
        return fail(
          `"${spec.name}" needs historical availability dates or timestamps in "${spec.availableAt}".`
        );
      const visibleDate = date ?? marketDate(market, new Date(timestamp ?? ""));
      if (visibleDate <= through)
        events.push({ dataset: spec.name, visibleDate, row: record });
    }
    if (previousCount === events.length)
      return fail(
        `"${spec.name}" has no verified observations available by the end of the test.`
      );
    if (file.source)
      sources.push({
        title: file.source.title ?? spec.name,
        url: file.source.url,
      });
  }
  const job = backtestJob.safeParse({
    engineVersion: 1,
    request: input.request,
    dataDigest: createHash("sha256")
      .update(JSON.stringify({ history, events }))
      .digest("hex"),
    symbols: instruments.map(({ symbol }) => symbol),
    from,
    through,
    code: input.code,
    feeBps: input.feeBps,
    parameters: input.parameters,
    history,
    events,
  });
  if (!job.success)
    return fail(
      "The historical inputs exceed the supported range or are incomplete."
    );
  return {
    status: "ok" as const,
    job: job.data,
    currency: unit,
    symbols: job.data.symbols,
    sources: [
      ...new Map(sources.map((source) => [source.url, source])).values(),
    ],
  };
}
