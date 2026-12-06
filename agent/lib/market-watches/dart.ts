import {
  searchDartFilings,
  resolveDartCompany,
} from "@agent/lib/filings/opendart-search";
import type { finishMarketWatch } from "@db/services/market-watches";
import { marketDate } from "@shared/market-data/toss";
import type { MarketWatchRule } from "@shared/market-data/watch";

type DartRule = Extract<MarketWatchRule, { kind: "dart_filing" }>;
type Watch = Parameters<typeof finishMarketWatch>[0];
type Result = Omit<Parameters<typeof finishMarketWatch>[1], "nextAt">;
type FilingPage = Extract<
  Awaited<ReturnType<typeof searchDartFilings>>,
  { status: "ok" }
>;

export async function readDartWatchFilings(
  company: string,
  startDate: string,
  endDate: string
) {
  const getPage = async (page: number) => {
    const result = await searchDartFilings({
      company,
      startDate,
      endDate,
      page,
      pageSize: 30,
    });
    if (result.status !== "ok")
      throw new Error("OpenDART could not resolve the watch company.");
    return result;
  };
  const first = await getPage(1);
  if (first.totalPages > 8)
    throw new Error(
      "The OpenDART watch window exceeds the supported filing volume."
    );
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, first.totalPages - 1) }, (_, index) =>
      getPage(index + 2)
    )
  );
  if (
    rest.some(
      ({ totalCount, totalPages }) =>
        totalCount !== first.totalCount || totalPages !== first.totalPages
    )
  ) {
    throw new Error(
      "The OpenDART listing changed during pagination. Retry the scan."
    );
  }
  const unique = new Map(
    [first, ...rest].flatMap(({ items }) =>
      items.map((filing) => [filing.receiptId, filing] as const)
    )
  );
  if (unique.size !== first.totalCount)
    throw new Error("The OpenDART listing is incomplete.");
  return [...unique.values()];
}

export async function prepareDartWatch(rule: DartRule, now = new Date()) {
  const issuer = await resolveDartCompany(rule.company);
  if (issuer.status !== "resolved") {
    const matches = issuer.candidates
      .map(
        ({ name, stockCode, corpCode }) => `${name} (${stockCode ?? corpCode})`
      )
      .join(", ");
    throw new Error(
      matches
        ? `Specify which OpenDART company to watch. Matches: ${matches}`
        : "OpenDART could not identify the company."
    );
  }
  return {
    rule: { ...rule, corpCode: issuer.corpCode },
    state: await captureDartWatchBaseline(issuer.corpCode, now),
  };
}

export async function captureDartWatchBaseline(
  corpCode: string,
  now = new Date()
) {
  const from = marketDate("KR", now);
  const filings = await readDartWatchFilings(corpCode, from, from);
  return { dart: { from, receipts: filings.map(toReceipt) } };
}

function toReceipt({ receiptId, filingDate }: FilingPage["items"][number]) {
  return { id: receiptId, date: filingDate };
}

function titleKey(title: string) {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export function checkDartWatch(
  watch: Watch,
  rule: DartRule,
  filings: FilingPage["items"],
  now: Date
): Result {
  const today = marketDate("KR", now);
  const armedDate = marketDate("KR", watch.armedAt);
  const cursor = watch.state.dart;
  // An older persisted watch may have no captured list. Establish a baseline
  // before comparing receipts from a date-only API.
  if (!cursor)
    return {
      status: "observed",
      state: { dart: { from: today, receipts: filings.map(toReceipt) } },
    };
  const known = new Map(
    cursor.receipts.map((receipt) => [receipt.id, receipt])
  );
  const titles = rule.titleContains.map(titleKey);
  const next = filings
    .toSorted(
      (a, b) =>
        a.filingDate.localeCompare(b.filingDate) ||
        a.receiptId.localeCompare(b.receiptId)
    )
    .find((filing) => {
      if (
        filing.corpCode !== rule.corpCode ||
        filing.filingDate < armedDate ||
        filing.filingDate > today ||
        known.has(filing.receiptId)
      )
        return false;
      const correction = /^\s*\[(?:기재|첨부)?정정\]/u.test(filing.title);
      if (
        (rule.corrections === "only" && !correction) ||
        (rule.corrections === "exclude" && correction)
      )
        return false;
      const title = titleKey(filing.title);
      return !titles.length || titles.some((term) => title.includes(term));
    });

  if (!next) {
    // Overlap the previous calendar day to pick up provider indexing delays.
    const yesterday = marketDate("KR", new Date(now.getTime() - 86_400_000));
    const from = cursor.from > yesterday ? cursor.from : yesterday;
    for (const filing of filings)
      known.set(filing.receiptId, toReceipt(filing));
    return {
      status: "observed",
      state: {
        dart: {
          from,
          receipts: [...known.values()].filter(({ date }) => date >= from),
        },
      },
    };
  }

  const key = `dart:${next.receiptId}`;
  const title = next.title.replace(/\s+/gu, " ");
  const filed =
    watch.language === "ko"
      ? `접수일 ${next.filingDate}`
      : `Filed ${next.filingDate}`;
  return {
    status: "observed",
    state: {
      dart: {
        from: cursor.from,
        receipts: [...cursor.receipts, toReceipt(next)],
      },
    },
    alert: {
      key,
      text: `${next.issuer} · ${title}\n${filed}`,
      evidence: {
        id: key,
        title: next.title,
        at: now.toISOString(),
        source: "DART",
        url: next.url,
        excerpt: filed,
      },
    },
  };
}
