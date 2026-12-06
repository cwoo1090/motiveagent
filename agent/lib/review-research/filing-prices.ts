import { readOpenDartDocument } from "@agent/lib/filings/opendart-document";
import { OpenDartError } from "@agent/lib/filings/opendart-http";
import { filingPassageRuns } from "@agent/lib/filings/passage-runs";

type ReportPeriod = "annual" | "half" | "q1" | "q3";

const periodSuffix: Record<ReportPeriod, readonly string[]> = {
  annual: ["", "연간", "사업연도"],
  half: ["상반기", "반기", "상반기누적", "반기누적"],
  q1: ["1분기", "1분기누적"],
  q3: ["3분기누적", "1~3분기", "1∼3분기"],
};

const priceTerm = /판매\s*(?:단가|가격)/u;
const volumeTerm = /판매\s*(?:량|수량)/u;
const numeric = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/u;
const identity = (s: string) => s.normalize("NFKC").trim().toLowerCase();

// A single table header and its data row must carry the SKU, both actual
// metrics, units and periods. Never join a price in one division's table to
// production capacity, shipments, sales amount or a company-wide volume.
function matchedModelRow(
  run: string,
  fiscalYear: number,
  period: ReportPeriod
) {
  if (/전망|예상|목표|계획|추정|forecast|estimate/iu.test(run)) return [];
  const result = [];
  const lines = run.split("\n");
  for (const [index, line] of lines.entries()) {
    const headers = line.split("|").map((cell) => cell.replace(/\s/gu, ""));
    if (
      headers.length !== 5 ||
      !/^(?:모델명|모델번호|제품코드|SKU)$/iu.test(headers[0] ?? "")
    )
      continue;
    const row = lines[index + 1]?.split("|").map((cell) => cell.trim());
    if (!row || row.length !== headers.length) continue;
    const model = row[0];
    if (!model || /합계|소계|전체|평균|기타|^[-–]$/u.test(model)) continue;
    const read = (year: number, kind: "price" | "quantity") => {
      const values = [];
      for (const [column, header] of headers.entries()) {
        const yearLabel = /^(\d{4})년/u.exec(header);
        if (Number(yearLabel?.[1]) !== year) continue;
        const label = header.slice(5);
        const metric =
          kind === "price"
            ? /(?:평균)?판매단가\((원|USD|EUR)\/(개|대|kg|톤|벌|매)\)$/u.exec(
                label
              )
            : /판매(?:량|수량)\((개|대|kg|톤|벌|매)\)$/u.exec(label);
        if (
          !metric ||
          !periodSuffix[period].includes(label.slice(0, metric.index))
        )
          continue;
        const text = row[column] ?? "";
        if (!numeric.test(text)) return null;
        const value = text.replaceAll(",", "");
        if (!Number.isFinite(Number(value)) || Number(value) <= 0) return null;
        values.push({ value, unit: metric.slice(1).join("/") });
      }
      return values.length === 1 ? values[0] : null;
    };
    const price = read(fiscalYear, "price"),
      priorPrice = read(fiscalYear - 1, "price");
    const volume = read(fiscalYear, "quantity"),
      priorVolume = read(fiscalYear - 1, "quantity");
    if (
      !price ||
      !priorPrice ||
      !volume ||
      !priorVolume ||
      price.unit !== priorPrice.unit ||
      volume.unit !== priorVolume.unit ||
      !price.unit.endsWith("/" + volume.unit)
    )
      continue;
    result.push({
      comparison: {
        kind: "pricing_power" as const,
        scope: model,
        price: { current: price.value, previous: priorPrice.value },
        quantity: { current: volume.value, previous: priorVolume.value },
        priceUnit: price.unit,
        quantityUnit: volume.unit,
      },
      excerpt: line + "\n" + (lines[index + 1] ?? ""),
    });
  }
  return result;
}

export async function readProductPrices(
  receiptId: string,
  fiscalYear: number,
  period: ReportPeriod,
  signal?: AbortSignal,
  pricingScope?: string | null
) {
  signal?.throwIfAborted();
  let document: Awaited<ReturnType<typeof readOpenDartDocument>>;
  try {
    document = await readOpenDartDocument({
      receiptId,
      questions: [
        "모델명 판매단가",
        "평균판매가격",
        "모델별 판매량",
        "판매실적 판매수량",
      ],
    });
  } catch (error) {
    if (
      (error instanceof OpenDartError &&
        ["013", "014", "too_large"].includes(error.status)) ||
      (error instanceof Error &&
        [
          "No OpenDART original or supported official viewer was available for this receipt.",
          "No readable passages in the official filing.",
        ].includes(error.message))
    ) {
      return {
        status: "unavailable" as const,
        retrievedAt: new Date().toISOString(),
        excerpts: [],
        reason:
          "해당 접수번호에서 검토할 수 있는 공시 원문 구절을 확보하지 못했습니다.",
      };
    }
    throw error;
  }
  signal?.throwIfAborted();
  const runs = [...new Set(document.passages.flatMap(filingPassageRuns))];
  const matches = runs.flatMap((run) =>
    matchedModelRow(run, fiscalYear, period)
  );
  const target = pricingScope && identity(pricingScope);
  const unique = new Map(
    matches
      .filter((m) => identity(m.comparison.scope) === target)
      .map((m) => [m.excerpt, m])
  );
  const [match] = unique.values();
  if (unique.size === 1 && match)
    return {
      status: "observed" as const,
      comparison: match.comparison,
      excerpts: [match.excerpt],
      retrievedAt: document.retrievedAt,
    };
  const excerpts = [
    ...new Set(
      [
        runs.find((run) => priceTerm.test(run)),
        runs.find((run) => volumeTerm.test(run)),
      ].filter((s): s is string => !!s)
    ),
  ];
  return {
    status: "unavailable" as const,
    retrievedAt: document.retrievedAt,
    excerpts,
    reason:
      "검토한 원문에서 단일 모델의 실현 판매단가와 판매수량을 두 기간에 걸쳐 같은 단위로 대조할 근거를 특정하지 못해 가격 결정력 판단을 보류합니다.",
  };
}
