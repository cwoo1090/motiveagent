import type { ReviewFilingSource } from "@shared/personal-memory/review-research";
import { openDartBytes, OpenDartError } from "@agent/lib/filings/opendart-http";
import { dartDocumentBlocks } from "@agent/lib/filings/opendart-passages";
import { readOpenDartXml } from "@agent/lib/filings/opendart-zip";

const scales = new Map([
  ["원", 1n],
  ["천원", 1000n],
  ["백만원", 1000000n],
  ["억원", 100000000n],
]);
const movements = {
  receivables: "매출채권의감소(증가)",
  inventory: "재고자산의감소(증가)",
  payables: "매입채무의증가(감소)",
};
type Focus = keyof typeof movements;
const compact = (text: string) => text.replace(/\s/gu, "");
const digits = "(?:\\d{1,24}|\\d{1,3}(?:,\\d{3}){1,7})";
const number = new RegExp(`^(?:-?${digits}|\\(${digits}\\))$`, "u");

function signed(input: string, unit: bigint) {
  if (!number.test(input)) return null;
  return BigInt(input.replace(/^\((.*)\)$/u, "-$1").replaceAll(",", "")) * unit;
}

// Reconcile the notes table to a dated line of the consolidated cash-flow
// statement. A similarly named line in a separate-company statement or a
// balance sheet cannot supply the operating cash impact of a movement.
export async function readAnnualCashNote(
  source: ReviewFilingSource,
  currency: string,
  focus?: Focus,
  signal?: AbortSignal
) {
  if (source.period !== "annual" || currency !== "KRW") return null;
  let bytes: Uint8Array;
  try {
    bytes = await openDartBytes(
      "document.xml",
      { rcept_no: source.receiptId },
      12 * 1024 * 1024,
      signal
    );
  } catch (error) {
    if (
      error instanceof OpenDartError &&
      ["013", "014", "too_large"].includes(error.status)
    )
      return null;
    throw error;
  }
  const original = await readOpenDartXml(
    bytes,
    source.receiptId + ".xml",
    24 * 1024 * 1024
  );
  signal?.throwIfAborted();
  const { blocks, truncated } = dartDocumentBlocks(original);
  if (truncated) return null;
  const dates = [source.periodLabel, source.previousPeriodLabel].flatMap((s) =>
    s.split(" ~ ")
  );
  if (dates.length !== 4) return null;
  const anchors = blocks.flatMap((text) => {
    const [section, caption, cols, line] = text.split("\n");
    if (
      !section ||
      !/^(?:\d+\.\s*)?연결재무제표$/u.test(section) ||
      !caption ||
      !/^연결\s*현금흐름표/u.test(caption) ||
      !cols ||
      !line
    )
      return [];
    const periods = [...caption.matchAll(/\d{4}[.-]\d{2}[.-]\d{2}/gu)].map(
      (m) => m[0].replaceAll(".", "-")
    );
    if (dates.some((date, i) => periods[i] !== date)) return [];
    const [title, current, prior] = line.split("|").map((s) => s.trim());
    const unit = scales.get(
      /\(단위\s*[:：]\s*([^)]*)\)/u.exec(caption)?.[1]?.trim() ?? ""
    );
    if (
      !unit ||
      compact(title ?? "") !== "영업활동으로인한자산부채의변동" ||
      !current ||
      !prior
    )
      return [];
    // Some DART tables repeat the balance caption/header over multiple lines.
    // Require the first two explicitly named fiscal terms in the same order.
    const terms = [...caption.matchAll(/제\s*(\d+)\s*기/gu)].map((m) => m[1]);
    const columnTerms = [...cols.matchAll(/제\s*(\d+)\s*기/gu)].map(
      (m) => m[1]
    );
    if (
      terms.length < 2 ||
      terms[0] !== columnTerms[0] ||
      terms[1] !== columnTerms[1]
    )
      return [];
    const a = signed(current, unit),
      b = signed(prior, unit);
    return a === null || b === null ? [] : [{ text, current: a, previous: b }];
  });
  if (anchors.length !== 1 || !anchors[0]) return null;
  const anchor = anchors[0];
  const sections = blocks.flatMap((text, i) =>
    /^(?:\d+\.)?연결재무제표주석\(\d+\)영업활동으로인한자산부채의변동$/u.test(
      compact(text)
    )
      ? [i]
      : []
  );
  if (sections.length !== 1 || sections[0] === undefined) return null;
  const index = sections[0];
  const heading = blocks[index];
  if (!heading) return null;
  const candidates = new Map<
    Focus,
    { label: string; current: bigint; previous: bigint; excerpt: string }
  >();
  const targets = focus
    ? [focus]
    : (["receivables", "inventory", "payables"] as const);
  // Traverse only this contiguous original table; a gap or unrelated caption
  // invalidates the candidate even if a later table happens to match.
  for (const excerpt of blocks.slice(index + 1, index + 129)) {
    const [section, caption, headers, data, ...extra] = excerpt.split("\n");
    if (
      !section ||
      !caption ||
      !data ||
      extra.length ||
      !/^(?:\d+\.)?연결재무제표주석$/u.test(compact(section)) ||
      compact(headers ?? "") !== "구분|당기|전기"
    )
      return null;
    const unit = scales.get(
      /^\(단위[:：](.+)\)$/u.exec(compact(caption))?.[1] ?? ""
    );
    if (!unit) return null;
    const cells = data.split("|").map((s) => s.trim());
    if (cells.length !== 3 || !cells[0]) return null;
    const [label, first, second] = cells;
    if (!first || !second) return null;
    if (/^(?:계|합계)$/u.test(label)) {
      if (
        signed(first, unit) !== anchor.current ||
        signed(second, unit) !== anchor.previous
      )
        return null;
      const [picked] = [...candidates.values()]
        .filter((item) => focus !== undefined || item.current < item.previous)
        .toSorted((l, r) => {
          const d = l.current - l.previous - (r.current - r.previous);
          return d < 0n ? -1 : d > 0n ? 1 : 0;
        });
      return picked
        ? {
            label: picked.label,
            currency,
            amount: {
              current: picked.current.toString(),
              previous: picked.previous.toString(),
            },
            excerpts: [anchor.text, heading, picked.excerpt, excerpt],
          }
        : null;
    }
    const key = targets.find((t) => movements[t] === compact(label));
    if (!key) continue;
    const current = signed(first, unit),
      previous = signed(second, unit);
    if (current === null || previous === null || candidates.has(key))
      return null;
    candidates.set(key, { label, current, previous, excerpt });
  }
  return null;
}
