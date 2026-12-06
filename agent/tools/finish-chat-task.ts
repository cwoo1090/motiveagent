import {
  comparisonPrincipal,
  sameComparisonTurn,
  comparisonChoices,
  selectedComparison,
  latestComparisonTable,
} from "@agent/lib/comparison-image/selection";
import { prepareComparisonImage } from "@agent/lib/comparison-image/prepare";
import { calls } from "eve/events";
import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";
import { evidenceRef } from "@agent/lib/evidence-references";
import {
  resolveAnalysisSources,
  sameEvidenceWorker,
} from "@agent/lib/python-analysis/sources";
import {
  comparisonEvidence,
  evidenceDocumentKey,
  hasMissingMagnitude,
  matchComparisonPassage,
} from "@agent/lib/comparison-evidence";
import {
  comparisonSlots,
  readComparisonScope,
  validateComparisonCoverage,
} from "@agent/lib/comparison-scope";
import {
  documentReadBySearch,
  type filingDocumentSchema,
} from "@agent/lib/filings/filing-evidence";
import { workerFetchScope } from "@agent/lib/worker-fetch-scope";
import { assertCreatedPriceChart } from "@agent/lib/market-quotes/chart-delivery";
import {
  keySourcesSchema,
  optionalChartIdSchema,
} from "@shared/chat/message-delivery";
import { appendKeySources } from "@shared/chat/reply-bubbles";
import { isSourceComparison, resolveModeValue } from "@agent/lib/mode";

export const chatTaskReplySchema = z.strictObject({
  answer: z.string().trim().min(1).max(20_000),
  chartId: optionalChartIdSchema,
  followUp: z.string().trim().min(1).max(240).nullable(),
});

function finish(dynamic: DynamicContext) {
  const data = comparisonPrincipal(dynamic)
    ? latestComparisonTable(dynamic)
    : undefined;
  const baseInput = chatTaskReplySchema.extend({
    keySources: keySourcesSchema.optional(),
  });
  return defineTool({
    description:
      "Deliver the completed assignment to the original chat. Once every requested item has been checked, call this tool directly as your final step. Write verified findings and any concrete limits in answer. Use keySources for the original source URLs of the main claims. The chat sends each URL on its own after the answer. Follow the user's preferences for sources and format. If research remains, use the research tools first.",
    inputSchema: data
      ? baseInput.extend({ visual: comparisonChoices(data).optional() })
      : baseInput,
    outputSchema: data
      ? chatTaskReplySchema.extend({ comparisonImageId: z.uuidv4().optional() })
      : chatTaskReplySchema,
    endsTurn: true,
    execute(input, context) {
      const { keySources, answer, chartId, followUp } = input;
      const result = { answer, followUp, ...(chartId && { chartId }) };
      assertCreatedPriceChart(result.chartId, context);
      const delivered = keySources
        ? chatTaskReplySchema.parse({
            ...result,
            answer: appendKeySources(result.answer, keySources),
          })
        : result;
      return data &&
        "visual" in input &&
        input.visual &&
        sameComparisonTurn(dynamic, context)
        ? prepareComparisonImage(
            context,
            selectedComparison(
              comparisonChoices(data).parse(input.visual),
              data
            ),
            data
          ).then((image) => ({
            ...delivered,
            ...image,
          }))
        : delivered;
    },
  });
}

const line = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]+$/u);
const sourceUrl = z.url({ protocol: /^https$/u });
const comparisonInput = z
  .strictObject({
    takeaway: line.describe(
      "One sentence comparing the direction or exact change on the same basis. Preserve thresholds in the underlying figures."
    ),
    rows: z.array(
      z.strictObject({
        label: line.describe("Subject and period, e.g. Company FY26 Q3."),
        value: line.describe(
          "Only the requested comparable figure, unit and basis."
        ),
        source: sourceUrl.describe(
          "Exact URL of the original release or filing from the issuer, its publication host, or its regulator for this period."
        ),
        driver: line
          .optional()
          .describe(
            "One short explanation explicitly tied to this period's metric by the source. State when the source gives no attribution."
          ),
        driverSource: sourceUrl
          .optional()
          .describe(
            "If the driver needs a separate citation, use the issuer's original commentary or regulator filing. A search-service copy is not an original; use the primary evidence for a narrower claim or state the gap."
          ),
      })
    ),
    gap: line
      .optional()
      .describe(
        "What could not be verified, with the affected subject or period."
      ),
    chartId: optionalChartIdSchema,
    followUp: chatTaskReplySchema.shape.followUp,
  })
  .refine(({ rows, gap }) => rows.length > 0 || gap !== undefined, {
    message: "Provide verified rows or a concrete verification gap.",
  });

function plainText(text: string) {
  return text.replace(/[\\`*_[\]<>~]/gu, "\\$&");
}

function linkedText(text: string, source: string) {
  const url = new URL(source).href
    .replaceAll("\\", "%5C")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  return `[${plainText(text)}](${url})`;
}

const finishComparison = defineTool({
  description:
    "Deliver the completed source comparison once. Supply plain text fields and one row per requested subject and period. Verify every figure and attributed driver in the cited primary evidence; use gap for missing evidence. The chat formats the rows and links.",
  inputSchema: comparisonInput,
  outputSchema: chatTaskReplySchema,
  endsTurn: true,
  execute({ takeaway, rows, gap, followUp, chartId }, context) {
    assertCreatedPriceChart(chartId, context);
    const lines = rows.map(({ label, value, source, driver, driverSource }) => {
      const figure = `- ${linkedText(label, source)} · ${plainText(value)}`;
      if (!driver) return figure;
      return `${figure} · ${driverSource && driverSource !== source ? linkedText(driver, driverSource) : plainText(driver)}`;
    });
    return chatTaskReplySchema.parse({
      answer: [plainText(takeaway), lines.join("\n"), gap && plainText(gap)]
        .filter(Boolean)
        .join("\n\n"),
      followUp,
      ...(chartId && { chartId }),
    });
  },
});

// The model sees one flat citation shape. Eve enforces the exclusive forms
// at admission; the scoped execution then verifies the actual source.
const citationInput = z
  .strictObject({
    ref: z
      .string()
      .optional()
      .describe("Issued ID of the passage supporting this claim."),
    url: z
      .string()
      .optional()
      .describe("Original HTTPS URL when using a literal citation."),
    quote: z
      .string()
      .optional()
      .describe("Contiguous verbatim passage when using a literal citation."),
  })
  .refine(
    ({ ref, url, quote }) =>
      ref !== undefined
        ? evidenceRef.safeParse(ref).success &&
          url === undefined &&
          quote === undefined
        : sourceUrl.safeParse(url).success && Boolean(quote?.trim()),
    {
      message:
        "Use either a valid issued ref or an original HTTPS URL and exact quote.",
    }
  );
const scopedInput = z.strictObject({
  takeaway: chatTaskReplySchema.shape.answer
    .optional()
    .describe(
      "Write the public conclusion in natural prose. Answer the original question, including any requested calculation from the reported figures and what the evidence leaves unknown. Omit for a request for figures only. The chat displays this text before the linked evidence."
    ),
  rows: z.array(
    z.strictObject({
      slotId: line.describe("The assigned subject-period slot ID."),
      period: line.describe(
        "The actual fiscal period identified from the source, e.g. 2027-Q2, 2026-10, 2026 or an ISO date."
      ),
      figures: z
        .array(
          z.strictObject({
            metric: line.describe(
              "Metric label and comparison basis in the user's language. Include the table's stated unit if its values omit it."
            ),
            amount: line.describe(
              "A verbatim numeric value including its sign and published units as printed in the quote. Keep the source precision; do not convert or round."
            ),
            source: citationInput,
          })
        )
        .min(1),
      driver: z
        .strictObject({
          text: line.describe(
            "Explain only the cause explicitly attributed to this period's measure in the quoted passage."
          ),
          source: citationInput.describe(
            "Cite the issued ref or exact passage attributing this period's result to the driver."
          ),
        })
        .optional(),
      driverGap: line
        .optional()
        .describe(
          "When a release lists milestones without attributing the period's result, check the issuer's commentary or filing. State the specific limit if that check still yields no explanation."
        ),
    })
  ),
  chartId: optionalChartIdSchema,
  gaps: z.array(
    z.strictObject({
      slotId: line,
      reason: line.describe(
        "Why this slot's reported period or figure could not be verified. Keep the gap to that period; include estimates or guidance only if requested."
      ),
    })
  ),
  followUp: chatTaskReplySchema.shape.followUp,
});

const figuresOnlyInput = scopedInput.extend({
  rows: z.array(
    scopedInput.shape.rows.element.omit({ driver: true, driverGap: true })
  ),
});

function citedPassage(
  ledger: ReturnType<typeof comparisonEvidence>,
  citation: z.infer<typeof citationInput>,
  claim: string,
  issued: ReadonlyMap<string, { url: string; passage: string }> | undefined
) {
  const source = citation.ref
    ? issued?.get(citation.ref)
    : citation.url && citation.quote
      ? matchComparisonPassage(ledger, {
          url: citation.url,
          passage: citation.quote,
        })
      : undefined;
  if (!source) {
    throw new Error(
      `${claim}: cite a verbatim passage from a primary source actually read in this task. Fetch the missing evidence or report the gap.`
    );
  }
  return source;
}

function passageLink(source: { url: string; passage: string }) {
  // Repeating an encoded filing paragraph for each figure can overflow the
  // chat reply (especially for non-Latin scripts). The original document link
  // still cites the same verified evidence.
  if (!source.passage.isWellFormed()) return source.url;
  const fragment = encodeURIComponent(source.passage).replaceAll("-", "%2D");
  if (fragment.length > 512) return source.url;
  const url = new URL(source.url);
  const anchor = url.hash.split(":~:")[0] ?? "";
  url.hash = `${anchor}:~:text=${fragment}`;
  return url.href;
}

function normalizedAmount(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[−﹣]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim();
}

function containsAmount(passage: string, amount: string) {
  const text = normalizedAmount(passage);
  const number = normalizedAmount(amount);
  if (!/\p{Nd}/u.test(number)) return false;
  let index = text.indexOf(number);
  while (index >= 0) {
    const before = text.slice(0, index);
    const after = text.slice(index + number.length);
    // A substring of another number, or the unsigned part of a loss, is not the reported value.
    const partialStart =
      /\p{Nd}$|\p{Nd}[.,]$|[+-]\s*\p{Sc}?\s*$|\p{Sc}\s*$/u.test(before);
    const partialEnd = /^\p{Nd}|^[.,]\p{Nd}|^\s*[%‰]/u.test(after);
    const insideAccountingLoss =
      /\(\s*\p{Sc}?\s*$/u.test(before) && /^\s*\)/u.test(after);
    if (
      !partialStart &&
      !partialEnd &&
      !insideAccountingLoss &&
      !hasMissingMagnitude(number, after)
    ) {
      return true;
    }
    index = text.indexOf(number, index + 1);
  }
  return false;
}

function scopedFinish(
  dynamic: DynamicContext,
  scope: NonNullable<ReturnType<typeof readComparisonScope>>,
  verifiedSearchReads: readonly z.infer<typeof filingDocumentSchema>[]
) {
  const slots = comparisonSlots(scope);
  return defineTool({
    description:
      "Deliver the finished comparison. Account for each assigned slot exactly once, as a verified row or a gap. Ground each figure and requested cause separately. Use driverGap when the source gives no clear cause. Use an issued source ref or a verified URL and exact quote for each figure and driver. Copy each reported amount from its own passage. The chat links to the original.",
    inputSchema: scope.includeDrivers ? scopedInput : figuresOnlyInput,
    outputSchema: chatTaskReplySchema,
    endsTurn: true,
    execute(
      { takeaway, rows, gaps, followUp, chartId }: z.infer<typeof scopedInput>,
      context
    ) {
      assertCreatedPriceChart(chartId, context);
      validateComparisonCoverage(scope, rows, gaps);
      const worker = workerFetchScope(context);
      const ledger = comparisonEvidence(
        context.messages,
        verifiedSearchReads.filter(
          (doc) =>
            worker &&
            doc.fetchScope?.taskId === worker.taskId &&
            doc.fetchScope.revision === worker.revision
        )
      );
      const refs = new Set<string>();
      const missingQuotes: { url: string; passage: string }[] = [];
      const hasOffloadedRead =
        dynamic.turn &&
        calls(dynamic.view, {
          kind: "tool",
          turnId: dynamic.turn.id,
        }).some(
          (call) =>
            call.outcome === "completed" &&
            call.output === undefined &&
            ["web_fetch", "search_filings", "read_filing"].includes(call.name)
        );
      function collect(source: z.infer<typeof citationInput>) {
        if (source.ref) refs.add(source.ref);
        else if (hasOffloadedRead && source.url && source.quote) {
          const claim = { url: source.url, passage: source.quote };
          if (!matchComparisonPassage(ledger, claim)) missingQuotes.push(claim);
        }
      }
      for (const row of rows) {
        for (const { source } of row.figures) collect(source);
        if (row.driver) collect(row.driver.source);
      }
      function render(
        issued?: ReadonlyMap<string, { url: string; passage: string }>
      ) {
        const lines = new Map<string, string>();
        for (const row of rows) {
          if (
            scope.includeDrivers &&
            Boolean(row.driver) === Boolean(row.driverGap)
          ) {
            throw new Error(
              `Slot ${row.slotId}: supply one sourced explanation or a concrete driverGap.`
            );
          }
          const fields = row.figures.map(({ metric, amount, source }) => {
            const claim = `Slot ${row.slotId}, ${metric}`;
            const evidence = citedPassage(ledger, source, claim, issued);
            if (!containsAmount(evidence.passage, amount)) {
              throw new Error(
                `${claim}: copy the complete signed amount in its original scale and precision from your figure quote.`
              );
            }
            return `${linkedText(metric, passageLink(evidence))} ${plainText(amount)}`;
          });
          if (scope.includeDrivers && row.driver) {
            const evidence = citedPassage(
              ledger,
              row.driver.source,
              `Slot ${row.slotId}, driver`,
              issued
            );
            fields.push(linkedText(row.driver.text, passageLink(evidence)));
          } else if (scope.includeDrivers && row.driverGap) {
            fields.push(plainText(row.driverGap));
          }
          lines.set(
            row.slotId,
            `${plainText(row.period)} · ${fields.join(" · ")}`
          );
        }
        const limits = new Map(
          gaps.map(({ slotId, reason }) => [slotId, reason])
        );
        const body = slots
          .map(({ slotId, subject, requestedPeriod }) => {
            const result = lines.get(slotId);
            if (result) return `- ${plainText(subject)} ${result}`;
            const reason = limits.get(slotId);
            if (!reason) throw new Error(`Missing comparison slot ${slotId}.`);
            return `- ${plainText(subject)} ${plainText(requestedPeriod)} · ${plainText(reason)}`;
          })
          .join("\n");
        return chatTaskReplySchema.parse({
          answer: rows.length && takeaway ? `${takeaway}\n\n${body}` : body,
          followUp,
          ...(chartId && { chartId }),
        });
      }
      if (!refs.size && !missingQuotes.length) return render();
      if (!sameEvidenceWorker(dynamic, context))
        throw new Error(
          "The cited refs belong to a different research turn or revision."
        );
      return resolveAnalysisSources(
        dynamic,
        missingQuotes,
        [...refs],
        [],
        context.abortSignal
      ).then((resolved) => {
        if (!resolved)
          throw new Error(
            "A cited ref or quote did not match an original read in this research turn and revision. Use a matching ref or its exact verified passage."
          );
        if (missingQuotes.length) {
          for (const source of resolved.sources) {
            const key = evidenceDocumentKey(source.url);
            if (key) ledger.set(key, [...(ledger.get(key) ?? []), source]);
          }
        }
        return render(resolved.references);
      });
    },
  });
}

export default defineDynamic((context) => {
  const scope = readComparisonScope(context);
  const worker = scope && workerFetchScope(context);
  const verified = worker
    ? calls(context.view, { kind: "tool", name: "search_filings" }).flatMap(
        (call) => {
          if (call.outcome !== "completed") return [];
          const doc = documentReadBySearch(call.input, call.output, worker);
          return doc ? [doc] : [];
        }
      )
    : [];
  return resolveModeValue(context, {
    "chat-task-worker": {
      "finish-chat-task": scope
        ? scopedFinish(context, scope, verified)
        : isSourceComparison(context)
          ? finishComparison
          : finish(context),
    },
  });
});
