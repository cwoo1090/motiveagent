import { XMLParser } from "fast-xml-parser";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { env } from "@shared/environment";
import type { MarketWatchObservation } from "@shared/market-data/watch";

const minute = 60_000;
const isoDate = z.iso.datetime({ offset: true });
const webUrl = z.url({ protocol: /^https?$/u }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
});

async function sourceFetch(url: string, init?: RequestInit) {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(9_000),
  });
  if (!response.ok)
    throw new Error(`Source returned HTTP ${String(response.status)}`);
  return response;
}

let nextSecRequestAt = 0;

async function secJson<T extends z.ZodType>(
  url: string,
  schema: T
): Promise<z.output<T>> {
  if (!env.SEC_EDGAR_USER_AGENT)
    throw new Error("SEC EDGAR is not configured.");
  const requestAt = Math.max(Date.now(), nextSecRequestAt);
  nextSecRequestAt = requestAt + 150;
  if (requestAt > Date.now()) await delay(requestAt - Date.now());
  const result: unknown = await (
    await sourceFetch(url, {
      headers: { "user-agent": env.SEC_EDGAR_USER_AGENT },
    })
  ).json();
  return schema.parse(result);
}

const secCompanies = z.object({
  fields: z.array(z.string()),
  data: z.array(z.array(z.union([z.string(), z.number()]).nullable())),
});
const secTicker = z.string().min(1);
let tickerIndex:
  | { expires: number; records: Promise<Map<string, string>> }
  | undefined;

export async function secCik(symbol: string) {
  if (!tickerIndex || tickerIndex.expires <= Date.now()) {
    const records = secJson(
      "https://www.sec.gov/files/company_tickers_exchange.json",
      secCompanies
    ).then(({ fields, data }) => {
      const tickerCol = fields.indexOf("ticker");
      const cikCol = fields.indexOf("cik");
      if (tickerCol < 0 || cikCol < 0)
        throw new Error("SEC company index is missing fields.");
      return new Map(
        data.flatMap((row) => {
          const ticker = secTicker.safeParse(row[tickerCol]).data,
            cik = row[cikCol];
          return ticker && /^\d{1,10}$/u.test(String(cik))
            ? [
                [
                  ticker.toUpperCase().replaceAll(".", "-"),
                  String(cik).padStart(10, "0"),
                ] as const,
              ]
            : [];
        })
      );
    });
    tickerIndex = { expires: Date.now() + 24 * 60 * minute, records };
    void records.catch(() => {
      if (tickerIndex?.records === records) tickerIndex = undefined;
    });
  }
  return (await tickerIndex.records).get(
    symbol.toUpperCase().replaceAll(".", "-")
  );
}

const secRecent = z.object({
  filings: z.object({
    recent: z.object({
      accessionNumber: z.array(z.string()),
      acceptanceDateTime: z.array(z.string()),
      form: z.array(z.string()),
      primaryDocument: z.array(z.string()),
      primaryDocDescription: z.array(z.string()),
    }),
  }),
});

export async function secFilings(symbol: string) {
  const cik = await secCik(symbol);
  if (!cik)
    throw new Error("The symbol is missing from the SEC company index.");
  const {
    filings: { recent },
  } = await secJson(
    `https://data.sec.gov/submissions/CIK${cik}.json`,
    secRecent
  );
  return recent.accessionNumber.flatMap((accession, index) => {
    const at = isoDate.safeParse(recent.acceptanceDateTime[index]).data;
    const doc = recent.primaryDocument[index];
    const form = recent.form[index];
    if (
      !at ||
      !form ||
      !doc ||
      !/^[\w.-]+$/u.test(doc) ||
      !/^\d{10}-\d{2}-\d{6}$/u.test(accession)
    )
      return [];
    const evidence: MarketWatchObservation = {
      id: `sec:${accession}`,
      at,
      title: recent.primaryDocDescription[index]?.trim()
        ? recent.primaryDocDescription[index]
        : form,
      source: "SEC EDGAR",
      url: `https://www.sec.gov/Archives/edgar/data/${String(Number(cik))}/${accession.replaceAll("-", "")}/${doc}`,
    };
    return [{ form, evidence }];
  });
}

const rssText = new XMLParser({
  processEntities: false,
  parseTagValue: false,
  isArray: (_, path) => path === "rss.channel.item",
});
const rss = z.object({
  rss: z.object({
    channel: z.object({ item: z.array(z.unknown()).optional() }),
  }),
});
const rssItem = z.object({
  title: z.string().min(1),
  link: webUrl,
  pubDate: z.string(),
  guid: z
    .union([
      z.string().min(1),
      z
        .object({ "#text": z.string().min(1) })
        .transform((item) => item["#text"]),
    ])
    .optional(),
  description: z.string().optional(),
});

export async function issuerReleases(
  feed: string
): Promise<MarketWatchObservation[]> {
  const response = await sourceFetch(feed);
  const xml = await response.text();
  if (xml.length > 1_000_000 || /<!DOCTYPE|<!ENTITY/iu.test(xml))
    throw new Error("Unsupported issuer RSS document.");
  const {
    rss: { channel },
  } = rss.parse(rssText.parse(xml));
  return (channel.item ?? []).flatMap((raw) => {
    const item = rssItem.safeParse(raw).data;
    if (!item) return [];
    const at = Date.parse(item.pubDate);
    if (!Number.isFinite(at)) return [];
    const guid = item.guid ?? item.link;
    return [
      {
        id: `ir:${guid}`,
        title: item.title,
        url: item.link,
        at: new Date(at).toISOString(),
        source: "Issuer IR",
        excerpt: item.description?.slice(0, 900),
      },
    ];
  });
}

const exaResults = z.object({ results: z.array(z.unknown()) });
const exaItem = z.object({
  url: webUrl,
  title: z.string().min(1),
  publishedDate: isoDate,
  highlights: z.array(z.string()).optional(),
});

export async function discoverNews(
  query: string,
  since: Date
): Promise<MarketWatchObservation[]> {
  if (!env.EXA_API_KEY) throw new Error("Exa is not configured.");
  const response = await sourceFetch("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "x-api-key": env.EXA_API_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query,
      type: "lite",
      category: "news",
      startPublishedDate: since.toISOString(),
      numResults: 12,
      contents: { highlights: true },
    }),
  });
  const { results } = exaResults.parse(await response.json());
  return results.flatMap((raw) => {
    const found = exaItem.safeParse(raw).data;
    if (!found) return [];
    const url = new URL(found.url);
    url.hash = "";
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^(utm_|fbclid$|gclid$)/iu.test(key)) url.searchParams.delete(key);
    }
    return [
      {
        id: `news:${url.href}`,
        title: found.title.slice(0, 300),
        url: url.href,
        at: found.publishedDate,
        source: url.hostname,
        excerpt: found.highlights?.join(" ").slice(0, 900),
      },
    ];
  });
}
