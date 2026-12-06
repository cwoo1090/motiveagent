import type { ToolContext } from "eve/tools";
import { describe, expect, it } from "vitest";
import { filingPassageGap } from "./filings/passage-runs";
import {
  comparisonEvidence,
  matchComparisonPassage,
} from "./comparison-evidence";

type Message = ToolContext["messages"][number];
type Result = Extract<
  Extract<Message, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>;
const original = "https://issuer.example/results?quarter=2#segment";
const commentary = "https://issuer.example/cfo";
const sales =
  "Data Center’s revenue was $89.0 billion, up 117% year over year.";
const attribution =
  "Growth was driven by the ramp of Blackwell Ultra infrastructure.";

function toolResult(toolName: string, output: Result["output"]): Result {
  return { type: "tool-result", toolName, toolCallId: "call-1", output };
}

function results(...parts: Result[]): Message {
  return { role: "tool", content: parts };
}

describe("comparison evidence", () => {
  it("cites the verified inputs of a saved calculation when comparing figures on a later turn", () => {
    const quote = {
      url: "https://example.org/earnings",
      passage: "Q1 revenue was $15 million.",
    };
    const invented = { url: quote.url, passage: "Q1 revenue was $25 million." };
    const output = {
      status: "ok",
      snapshot_id: "f1bb1104-f643-4ae4-b6ee-57943b963a04",
      sources: [quote],
      result: { sources: [invented] },
    };
    const entry = toolResult("run_python", { type: "json", value: output });
    const evidence = comparisonEvidence([results(entry)]);
    expect(matchComparisonPassage(evidence, quote)).toEqual(quote);
    expect(matchComparisonPassage(evidence, invented)).toBeUndefined();
    expect(
      matchComparisonPassage(
        comparisonEvidence([{ role: "assistant", content: [entry] }]),
        quote
      )
    ).toBeUndefined();
    const failed = toolResult("run_python", {
      type: "json",
      value: { ...output, status: "error" },
    });
    expect(
      matchComparisonPassage(comparisonEvidence([results(failed)]), quote)
    ).toBeUndefined();
  });

  it("supports the exact passages returned by an official filing read at either receipt URL", () => {
    const receiptId = "20261130000123";
    const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
    const documentUrl = `https://dart.fss.or.kr/report/viewer.do?rcpNo=${receiptId}&dcmNo=321`;
    const quote = "매출액 단위 백만원 25,000";
    const doc = {
      receiptId,
      url,
      documentUrl,
      source: "dart_viewer",
      truncated: false,
      retrievedAt: "2026-12-01T00:00:00Z",
      passages: [quote],
    };
    const entry = toolResult("read_filing", { type: "json", value: doc });
    for (const link of [url, documentUrl]) {
      expect(
        matchComparisonPassage(comparisonEvidence([results(entry)]), {
          url: link,
          passage: quote,
        })
      ).toEqual({ url: link, passage: quote });
    }
    const ignored = comparisonEvidence([
      { role: "assistant", content: [entry] },
      results(
        toolResult("search_filings", { type: "json", value: doc }),
        toolResult("read_filing", {
          type: "json",
          value: { ...doc, receiptId: "20261130000121" },
        }),
        toolResult("read_filing", {
          type: "json",
          value: { ...doc, documentUrl: documentUrl + "&crtfc_key=private" },
        })
      ),
    ]);
    expect(
      matchComparisonPassage(ignored, { url, passage: quote })
    ).toBeUndefined();
  });

  it("compares only within continuous filing runs, including verified inline search reads", () => {
    const receiptId = "20261130000123";
    const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
    const first = "Term begins\n2027";
    const last = "Earnings | 25 billion";
    const doc = {
      receiptId,
      url,
      documentUrl: url,
      retrievedAt: "2026-12-01T00:00:00Z",
      source: "opendart" as const,
      truncated: true,
      passages: [first + filingPassageGap + last],
    };
    const direct = toolResult("read_filing", { type: "json", value: doc });
    for (const evidence of [
      comparisonEvidence([results(direct)]),
      comparisonEvidence([], [doc]),
    ]) {
      expect(
        matchComparisonPassage(evidence, { url, passage: "Term begins 2027" })
          ?.passage
      ).toBe(first);
      expect(
        matchComparisonPassage(evidence, { url, passage: last })?.passage
      ).toBe(last);
      for (const join of ["\n", " ", filingPassageGap, " […] "]) {
        expect(
          matchComparisonPassage(evidence, {
            url,
            passage: first + join + last,
          })
        ).toBeUndefined();
      }
    }
  });

  it.each(["exa_search", "openrouter_web_search"])(
    "binds %s figures and fetched attribution to their own passages and URLs",
    (name) => {
      const evidence = comparisonEvidence([
        results(
          toolResult(name, {
            type: "json",
            value: {
              status: "completed",
              results: [{ url: original, excerpt: sales }],
            },
          }),
          toolResult("web_fetch", {
            type: "json",
            value: { url: commentary, excerpts: [attribution] },
          })
        ),
      ]);
      expect(
        matchComparisonPassage(evidence, {
          url: original.replace("#segment", ""),
          passage: sales.replace("’", "'").replace("was ", "was\n "),
        })
      ).toEqual({ url: original, passage: sales });
      expect(
        matchComparisonPassage(evidence, {
          url: commentary,
          passage: attribution,
        })
      ).toEqual({ url: commentary, passage: attribution });
      expect(
        matchComparisonPassage(evidence, {
          url: original,
          passage: attribution,
        })
      ).toBeUndefined();
      expect(
        matchComparisonPassage(evidence, {
          url: original,
          passage: sales.replace("117", "17"),
        })
      ).toBeUndefined();
      expect(
        matchComparisonPassage(evidence, {
          url: original.replace("quarter=2", "quarter=3"),
          passage: sales,
        })
      ).toBeUndefined();
    }
  );

  it("accepts a provider-executed Gateway highlight and preserves non-English text", () => {
    const observed = "데이터센터  매출은 전년보다 97% 증가했다.";
    const part = toolResult("web_search", {
      type: "json",
      value: {
        results: [
          { url: original, highlights: [observed, "다른 페이지 구간"] },
        ],
      },
    });
    for (const role of ["tool", "assistant"] as const) {
      const ledger = comparisonEvidence([{ role, content: [part] }]);
      expect(
        matchComparisonPassage(ledger, {
          url: original,
          passage: "데이터센터 매출은 전년보다 97% 증가했다.",
        })
      ).toEqual({ url: original, passage: observed });
      expect(
        matchComparisonPassage(ledger, {
          url: original,
          passage: "증가했다. 다른 페이지 구간",
        })
      ).toBeUndefined();
    }
  });

  it("cannot clip a digit, decimal, or sign from the edge of an observed number", () => {
    const ledger = comparisonEvidence([
      results(
        toolResult("web_search", {
          type: "json",
          value: {
            results: [
              {
                url: original,
                highlights: [
                  "Revenue grew 117% and cash flow was −12.35 billion.",
                ],
              },
            ],
          },
        })
      ),
    ]);
    for (const passage of [
      "grew 11",
      "17% and cash",
      "12.35 billion",
      "cash flow was −12",
      "cash flow was −12.3",
    ]) {
      expect(
        matchComparisonPassage(ledger, { url: original, passage })
      ).toBeUndefined();
    }
  });

  it("ignores user text, fabricated URLs, failed calls, other tools and URL-only hits", () => {
    const supplied = {
      status: "completed",
      results: [{ url: original, excerpt: sales }],
    };
    const ledger = comparisonEvidence([
      { role: "user", content: JSON.stringify(supplied) },
      { role: "assistant", content: JSON.stringify(supplied) },
      results(
        toolResult("exa_search", { type: "error-json", value: supplied }),
        toolResult("exa_search", {
          type: "json",
          value: { ...supplied, status: "unavailable" },
        }),
        toolResult("read_memory", { type: "json", value: supplied }),
        toolResult("exa_search", {
          type: "json",
          value: {
            status: "completed",
            results: [{ url: original, title: sales }],
          },
        }),
        toolResult("web_fetch", {
          type: "json",
          value: { url: original, content: sales },
        })
      ),
    ]);
    expect(
      matchComparisonPassage(ledger, { url: original, passage: sales })
    ).toBeUndefined();
  });

  it("preserves printed magnitudes and can select a later complete occurrence", () => {
    const observed =
      "Revenue: $107.6 billion. 해외 매출 5조원. EPS: $1.25 in Q2.";
    const ledger = comparisonEvidence([
      results(
        toolResult("web_search", {
          type: "json",
          value: { results: [{ url: original, highlights: [observed] }] },
        })
      ),
    ]);
    for (const passage of [
      "Revenue: $107.6",
      "Revenue: $107.6 b",
      "해외 매출 5",
      "해외 매출 5조",
    ]) {
      expect(
        matchComparisonPassage(ledger, { url: original, passage })
      ).toBeUndefined();
    }
    for (const passage of [
      "Revenue: $107.6 billion",
      "해외 매출 5조원",
      "EPS: $1.25",
    ]) {
      expect(
        matchComparisonPassage(ledger, { url: original, passage })
      ).toEqual({ url: original, passage });
    }
    const repeated = comparisonEvidence([
      results(
        toolResult("web_search", {
          type: "json",
          value: {
            results: [
              {
                url: original,
                highlights: ["Amount 10M shares, Amount 10 shares."],
              },
            ],
          },
        })
      ),
    ]);
    expect(
      matchComparisonPassage(repeated, { url: original, passage: "Amount 10" })
    ).toEqual({ url: original, passage: "Amount 10" });
  });

  it("excludes a search-service transcript copy and a quote containing just digits", () => {
    const mirror =
      "https://exa.ai/library/organization/issuer/earnings/quarter/transcript";
    const ledger = comparisonEvidence([
      results(
        toolResult("web_search", {
          type: "json",
          value: {
            results: [
              { url: mirror, highlights: [sales] },
              { url: original, highlights: [sales] },
            ],
          },
        })
      ),
    ]);
    expect(
      matchComparisonPassage(ledger, { url: mirror, passage: sales })
    ).toBeUndefined();
    expect(
      matchComparisonPassage(ledger, { url: original, passage: "117%" })
    ).toBeUndefined();
  });
});
