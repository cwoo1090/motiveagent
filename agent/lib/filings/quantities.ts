// A DART table can print dates as 2026.12.01 and a Korean note as
// 2026년 12월 1일. Compare complete dates and monetary quantities, not isolated
// digit strings that might coincidentally occur in an unrelated row.
const decimal = String.raw`[+-]?\d+(?:,\d{3})*(?:\.\d+)?`;
const scale = String.raw`[십백천]?[조억만]|[십백천]`;
const amounts = new RegExp(
  `(?:(?:${decimal}\\s*(?:${scale})\\s*)+(?:${decimal}\\s*)?|${decimal}\\s*)원`,
  "gu"
);
const factors = new Map(
  Object.entries({
    십: 1,
    백: 2,
    천: 3,
    만: 4,
    억: 8,
    조: 12,
  })
);

function decimalValue(raw: string, exponent = 0) {
  const [integer = "0", fraction = ""] = raw.replaceAll(",", "").split(".");
  return {
    value: BigInt(integer + fraction),
    exponent: exponent - fraction.length,
  };
}

function normalizedNumber(value: bigint, exponent: number) {
  if (value === 0n) return "0";
  const digits = value.toString();
  const trimmed = digits.replace(/0+$/u, "");
  return trimmed + "e" + String(exponent + digits.length - trimmed.length);
}

function won(amount: string) {
  const sign = amount.startsWith("-") ? -1n : 1n;
  const magnitude = amount.replace(/^[+-]/u, "");
  const parts = [
    ...magnitude.matchAll(new RegExp(`(${decimal})\\s*(${scale})?`, "gu")),
  ].map(([, number, unit = ""]) =>
    decimalValue(
      number ?? "0",
      unit.split("").reduce((n, c) => n + (factors.get(c) ?? 0), 0)
    )
  );
  const precision = Math.min(...parts.map((part) => part.exponent));
  const total = parts.reduce(
    (sum, p) => sum + p.value * 10n ** BigInt(p.exponent - precision),
    0n
  );
  return "won:" + normalizedNumber(sign * total, precision);
}

function quantities(text: string, officialRow = false) {
  const keys = new Set<string>();
  let remaining = text.normalize("NFKC").replace(/−/gu, "-");
  if (officialRow) remaining = remaining.replace(/^\s*\d{1,2}[.)]\s+/u, "");
  const unit = officialRow
    ? /[(]\s*([십백천]?[조억만]|[십백천])?원\s*[)]|단위\s*[:：]\s*([십백천]?[조억만]|[십백천])?원/u.exec(
        remaining
      )
    : null;
  const percentUnit = officialRow && /\(\s*%\s*\)/u.test(remaining);
  const datePattern =
    /(?<!\d)(\d{4})\s*(?:년\s*|[-./]\s*)(\d{1,2})\s*(?:월\s*|[-./]\s*)(\d{1,2})(?:\s*일)?(?!\d)/gu;
  remaining = remaining.replace(
    datePattern,
    (_s: string, year: string, month: string, day: string) => {
      const ym = year + "-" + month.padStart(2, "0");
      const md = month.padStart(2, "0") + "-" + day.padStart(2, "0");
      keys.add("date:" + year + "-" + md);
      if (officialRow) {
        keys.add("month:" + ym);
        keys.add("md:" + md);
        keys.add("year:" + year);
      }
      return " ";
    }
  );
  remaining = remaining
    .replace(
      /(\d{4})\s*년\s*(\d{1,2})\s*월/gu,
      (_s: string, y: string, m: string) => {
        keys.add("month:" + y + "-" + m.padStart(2, "0"));
        return " ";
      }
    )
    .replace(
      /(\d{1,2})\s*월\s*(\d{1,2})\s*일/gu,
      (_s: string, m: string, d: string) => {
        keys.add("md:" + m.padStart(2, "0") + "-" + d.padStart(2, "0"));
        return " ";
      }
    )
    .replace(/(\d{4})\s*년/gu, (_s: string, y: string) => {
      keys.add("year:" + y);
      return " ";
    });
  remaining = remaining.replace(amounts, (amount) => {
    keys.add(won(amount));
    return " ";
  });
  for (const [, raw, suffix] of remaining.matchAll(
    new RegExp(`(${decimal})\\s*(%|배|대|건|개월|분기)?`, "gu")
  )) {
    if (!raw) continue;
    const n = decimalValue(raw);
    const key = normalizedNumber(n.value, n.exponent);
    keys.add((suffix ?? "number") + ":" + key);
    if (!suffix && unit) keys.add(won(raw + (unit[1] ?? unit[2] ?? "") + "원"));
    if (!suffix && percentUnit) keys.add("%:" + key);
  }
  return keys;
}

export function completeFilingCitations(
  finding: string,
  rows: readonly string[],
  selected: readonly number[],
  budget: number
) {
  const included = new Set(selected);
  const missing = quantities(finding);
  const printed = rows.map((row) => quantities(row, true));
  for (const index of included)
    for (const key of printed[index] ?? []) missing.delete(key);
  while (missing.size) {
    let best = -1;
    let covered = 0;
    for (const [index, keys] of printed.entries()) {
      if (included.has(index)) continue;
      const count = [...keys].filter((key) => missing.has(key)).length;
      if (count > covered) {
        best = index;
        covered = count;
      }
    }
    if (best < 0 || included.size >= budget)
      throw new Error(
        "A current filing figure or date lacks an attachable official row."
      );
    included.add(best);
    for (const key of printed[best] ?? []) missing.delete(key);
  }
  return [...included];
}
