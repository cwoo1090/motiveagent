import { z } from "zod";
import { isoDateInput } from "@shared/market-data/iso-date";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import { openDartBytes, OpenDartError } from "./opendart-http";
import { readOpenDartXml } from "./opendart-zip";

export const dartFilingSearchSchema = z.strictObject({
  company: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .optional()
    .describe(
      "Korean company name, 6-character KRX stock code, or 8-digit OpenDART corporation ID. Omit for market-wide search."
    ),
  startDate: isoDateInput.describe(
    "Inclusive start filing date, YYYY-MM-DD, Korean calendar."
  ),
  endDate: isoDateInput.describe(
    "Inclusive end filing date, YYYY-MM-DD, Korean calendar."
  ),
  type: z
    .enum(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"])
    .optional()
    .describe(
      "Optional disclosure type: A periodic, B material events, C issuance, D equity holdings, E other, F audit, G fund, H securitization, I exchange (including supply contracts), J fair trade."
    ),
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(30).default(10),
});

interface Corporation {
  corpCode: string;
  name: string;
  stockCode?: string;
}

const dayMs = 86_400_000;
const receipt = z.string().regex(/^\d{14}$/u);
const officialPage = z.object({
  status: z.string().regex(/^\d{3}$/u),
  page_no: z.coerce.number().int().positive(),
  total_page: z.coerce.number().int().nonnegative(),
  total_count: z.coerce.number().int().nonnegative(),
  list: z
    .array(
      z.object({
        corp_code: z.string().regex(/^\d{8}$/u),
        corp_name: z.string().trim().min(1).max(300),
        stock_code: z.string().trim().optional(),
        report_nm: z.string().trim().min(1).max(550),
        rcept_no: receipt,
        rcept_dt: z.string().regex(/^\d{8}$/u),
        rm: z.string().trim().max(100).optional(),
      })
    )
    .max(30),
});

function normalizeName(name: string) {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/주식회사|\(주\)|\s+/gu, "");
}

const entities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);
function xmlText(text: string) {
  return text
    .trim()
    .replace(
      /&(amp|lt|gt|quot|apos);/gu,
      (_, entity: string) => entities.get(entity) ?? ""
    );
}

async function loadCorporations() {
  const bytes = await openDartBytes("corpCode.xml", {}, 12 * 1024 * 1024);
  const xml = await readOpenDartXml(bytes, "CORPCODE.xml", 64 * 1024 * 1024);
  const names = new Map<string, Corporation[]>();
  const listed = new Map<string, Corporation[]>();
  const codes = new Set<string>();
  if (
    !/<result>/u.test(xml) ||
    !/<\/result>/u.test(xml) ||
    /<!DOCTYPE|<!ENTITY/iu.test(xml)
  )
    throw new OpenDartError("invalid_company_directory");
  // The official archive contains over 100,000 uniform records. Read the
  // fields we index without building a second full XML tree for the archive.
  for (const match of xml.matchAll(/<list>([\s\S]*?)<\/list>/gu)) {
    const row = match[1] ?? "";
    const corpCode = /<corp_code>\s*(\d{8})\s*<\/corp_code>/u.exec(row)?.[1];
    const rawName = /<corp_name>([^<]{1,500})<\/corp_name>/u.exec(row)?.[1];
    if (!corpCode || !rawName || codes.has(corpCode)) continue;
    const name = xmlText(rawName);
    const normalized = normalizeName(name);
    if (!normalized) continue;
    codes.add(corpCode);
    const stockCode = /<stock_code>\s*([A-Z0-9]{6})\s*<\/stock_code>/u.exec(
      row
    )?.[1];
    const corp = { corpCode, name, ...(stockCode && { stockCode }) };
    const sameName = names.get(normalized);
    if (sameName) sameName.push(corp);
    else names.set(normalized, [corp]);
    if (stockCode) {
      const sameTicker = listed.get(stockCode);
      if (sameTicker) sameTicker.push(corp);
      else listed.set(stockCode, [corp]);
    }
  }
  if (!names.size || !listed.size)
    throw new OpenDartError("invalid_company_directory");
  return { names, listed };
}

let directory:
  | { expires: number; data: Awaited<ReturnType<typeof loadCorporations>> }
  | undefined;
let downloading: ReturnType<typeof loadCorporations> | undefined;
async function corporations() {
  if (directory && directory.expires > Date.now()) return directory.data;
  downloading ??= loadCorporations()
    .then((data) => {
      directory = { data, expires: Date.now() + dayMs };
      return data;
    })
    .finally(() => {
      downloading = undefined;
    });
  return downloading;
}

export async function resolveDartCompany(company: string) {
  if (/^\d{8}$/u.test(company))
    return { status: "resolved", corpCode: company } as const;
  const { names, listed } = await corporations();
  const name = normalizeName(company);
  let matches = listed.get(name.toUpperCase()) ?? names.get(name);
  if (!matches?.length) {
    const market = resolveMarketInstrument(company);
    if (market.status === "resolved" && market.market === "KR")
      matches = listed.get(market.symbol);
  }
  if (matches?.length === 1 && matches[0])
    return { status: "resolved", corpCode: matches[0].corpCode } as const;
  if (matches?.length)
    return {
      status: "ambiguous_company",
      candidates: matches.slice(0, 8),
    } as const;
  // A partial name can suggest a listed issuer; it never silently selects it.
  const candidates: Corporation[] = [];
  if (name.length >= 2 && !/^\d+$/u.test(name)) {
    for (const group of listed.values()) {
      for (const corp of group) {
        if (normalizeName(corp.name).includes(name)) candidates.push(corp);
      }
      if (candidates.length >= 8) break;
    }
  }
  return {
    status: candidates.length ? "ambiguous_company" : "company_not_found",
    candidates: candidates.slice(0, 8),
  } as const;
}

function assertDates(start: string, end: string, marketWide: boolean) {
  if (end < start) throw new OpenDartError("invalid_date_order");
  if (!marketWide) return;
  const date = new Date(start + "T00:00:00Z");
  const limit = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 4, 0)
  );
  limit.setUTCDate(Math.min(date.getUTCDate(), limit.getUTCDate()));
  if (end > limit.toISOString().slice(0, 10))
    throw new OpenDartError("market_search_max_3_months");
}

function emptyPage(page: number) {
  return {
    status: "ok" as const,
    items: [],
    page,
    totalCount: 0,
    totalPages: 0,
    nextPage: null,
  };
}

async function loadPage(params: Record<string, string>) {
  const page = Number(params.page_no);
  let raw: unknown;
  try {
    const bytes = await openDartBytes("list.json", params, 512 * 1024);
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (!(error instanceof OpenDartError))
      throw new OpenDartError("invalid_filing_list");
    if (error.status !== "013") throw error;
    return emptyPage(page);
  }
  // Check status independent of JSON key order and never echo provider messages.
  const info = z
    .object({ status: z.string().regex(/^\d{3}$/u) })
    .safeParse(raw);
  if (!info.success) throw new OpenDartError("invalid_filing_list");
  if (info.data.status === "013") return emptyPage(page);
  if (info.data.status !== "000") throw new OpenDartError(info.data.status);
  const parsed = officialPage.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.page_no !== page ||
    parsed.data.list.length > Number(params.page_count)
  )
    throw new OpenDartError("invalid_filing_list");
  const data = parsed.data;
  const items = data.list.map((item) => {
    const date = z.iso
      .date()
      .safeParse(item.rcept_dt.replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3"));
    if (
      !date.success ||
      (params.corp_code && item.corp_code !== params.corp_code) ||
      item.rcept_dt < (params.bgn_de ?? "") ||
      item.rcept_dt > (params.end_de ?? "")
    )
      throw new OpenDartError("invalid_filing_row");
    return {
      receiptId: item.rcept_no,
      issuer: item.corp_name,
      title: item.report_nm,
      filingDate: date.data,
      corpCode: item.corp_code,
      ...(item.stock_code && { stockCode: item.stock_code }),
      ...(item.rm && { flags: item.rm }),
      url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${item.rcept_no}`,
    };
  });
  return {
    status: "ok" as const,
    items,
    page,
    totalCount: data.total_count,
    totalPages: data.total_page,
    nextPage: page < data.total_page ? page + 1 : null,
  };
}

interface CachedPage {
  expires: number;
  result: ReturnType<typeof loadPage>;
  listed?: Awaited<ReturnType<typeof loadPage>>;
}

const pages = new Map<string, CachedPage>();

// Reuse only completed, validated official list rows. A date range or a
// timestamp on the document fetch cannot establish the receipt's filing date.
export function cachedFilingDate(receiptId: string) {
  const now = Date.now();
  for (const { expires, listed } of pages.values()) {
    if (expires <= now) continue;
    const item = listed?.items.find((row) => row.receiptId === receiptId);
    if (item) return item.filingDate;
  }
  return undefined;
}
export async function searchDartFilings(
  input: z.input<typeof dartFilingSearchSchema>
) {
  const { company, startDate, endDate, type, page, pageSize } =
    dartFilingSearchSchema.parse(input);
  assertDates(startDate, endDate, !company);
  let corpCode: string | undefined;
  if (company) {
    const match = await resolveDartCompany(company);
    if (match.status !== "resolved") return match;
    corpCode = match.corpCode;
  }
  const params = {
    bgn_de: startDate.replaceAll("-", ""),
    end_de: endDate.replaceAll("-", ""),
    last_reprt_at: "N",
    sort: "date",
    sort_mth: "desc",
    page_no: String(page),
    page_count: String(pageSize),
    ...(type && { pblntf_ty: type }),
    ...(corpCode && { corp_code: corpCode }),
  };
  const cacheKey = JSON.stringify(params);
  const cached = pages.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (pages.size >= 128) {
    const oldest = pages.keys().next().value;
    if (oldest !== undefined) pages.delete(oldest);
  }
  const entry: CachedPage = {
    expires: Date.now() + 120_000,
    result: loadPage(params),
  };
  pages.set(cacheKey, entry);
  try {
    entry.listed = await entry.result;
    return entry.listed;
  } catch (error) {
    if (pages.get(cacheKey) === entry) pages.delete(cacheKey);
    throw error;
  }
}
