import { z } from "zod";
import snapshot from "./instruments.json";

const listedInstruments = z.array(
  z.tuple([
    z.string().regex(/^[A-Z0-9.-]{1,40}$/iu),
    z.string().min(1),
    z.string().nullable(),
    z.enum(["KR", "US"]),
    z.array(z.string()),
  ])
);

function normalizeName(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

const instruments = listedInstruments
  .parse(snapshot)
  .map(([symbol, name, englishName, market, aliases]) => ({
    symbol,
    name,
    market,
    labels: [name, englishName].filter((label): label is string =>
      Boolean(label)
    ),
    names: [name, englishName ?? ""].map(normalizeName).filter(Boolean),
    aliases: aliases.map(normalizeName).filter(Boolean),
  }));

// The quote resolver also accepts product and sector queries (e.g. "GPU").
// For retrieving personal notes only attach an issuer to an exact name,
// ticker, or spelling/abbreviation of that name.
const exactNames = new Map<string, readonly string[] | null>();
const tickers = new Map<string, readonly string[] | null>();
for (const instrument of instruments) {
  const nameAliases = instrument.aliases.filter((alias) =>
    instrument.names.some(
      (name) =>
        name.includes(alias) ||
        (/^[가-힣]{2,}$/u.test(alias) &&
          new RegExp(alias.split("").join(".*"), "u").test(name))
    )
  );
  const labels = [
    ...new Set([instrument.symbol, ...instrument.labels, ...nameAliases]),
  ];
  for (const label of new Set([...instrument.names, ...nameAliases])) {
    // A name shared by two listings cannot uniquely identify an issuer.
    exactNames.set(label, exactNames.has(label) ? null : labels);
  }
  tickers.set(
    instrument.symbol,
    tickers.has(instrument.symbol) ? null : labels
  );
}

export function exactMarketLabels(query: string) {
  const normalized = normalizeName(query);
  const labels = exactNames.get(normalized);
  // Many funds and warrants use their ticker verbatim as their display name.
  // Keep an ordinary English word from silently binding to one of those.
  if (labels && normalizeName(labels[0] ?? "") !== normalized) return labels;
  return tickers.get(query) ?? null;
}

const indexes = {
  kospi: { symbol: "KOSPI", name: "코스피" },
  코스피: { symbol: "KOSPI", name: "코스피" },
  kosdaq: { symbol: "KOSDAQ", name: "코스닥" },
  코스닥: { symbol: "KOSDAQ", name: "코스닥" },
} as const;

export function resolveMarketInstrument(query: string) {
  const ticker = query.trim().normalize("NFKC").toUpperCase();
  if (/^[A-Z0-9.-]+=[A-Z]+$/u.test(ticker)) {
    return { status: "not_found" } as const;
  }

  const normalized = normalizeName(query);
  const index = Object.entries(indexes).find(
    ([name]) => name === normalized
  )?.[1];
  if (index) {
    return {
      status: "resolved",
      ...index,
      market: "KR",
      unit: "POINTS",
    } as const;
  }

  let matches = instruments.filter(
    ({ symbol }) => symbol.toUpperCase() === ticker
  );
  if (matches.length === 0 && normalized) {
    matches = instruments.filter(({ names }) => names.includes(normalized));
  }
  if (matches.length === 0 && normalized) {
    matches = instruments.filter(
      ({ symbol, aliases }) =>
        normalizeName(symbol) === normalized || aliases.includes(normalized)
    );
  }
  const partial = matches.length === 0 && normalized.length >= 2;
  if (partial) {
    matches = instruments.filter(({ names, aliases }) =>
      [...names, ...aliases].some((name) => name.includes(normalized))
    );
  }

  const [instrument, ...otherMatches] = matches;
  if (!instrument) return { status: "not_found" } as const;
  if (partial || otherMatches.length > 0) {
    return {
      status: "ambiguous",
      candidates: matches.slice(0, 8).map(({ symbol, name, market }) => ({
        symbol,
        name,
        market,
      })),
    } as const;
  }
  return {
    status: "resolved",
    symbol: instrument.symbol,
    name: instrument.name,
    market: instrument.market,
    unit: instrument.market === "KR" ? "KRW" : "USD",
  } as const;
}
