import { comparisonPresentation } from "@shared/chat/comparison-image/contract";
import { canPrepareComparisonImage } from "@agent/lib/comparison-image/selection";
import { prepareCalculatedImage } from "@agent/lib/comparison-image/prepare";
import {
  attachmentPrincipal,
  privateTableFile,
  stagedAttachment,
} from "@agent/lib/chat-attachment-data";
import {
  calculationAnswer,
  calculationValuesText,
  renderCalculationAnswer,
} from "@agent/lib/python-analysis/final-reply";
import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import { scheduledRunIdentity } from "@agent/lib/schedules/identity";
import { isScheduledAgentRunLeaseActive } from "@db/services/scheduled-agent-run-leases";
import { isMotiveChatChannel } from "@shared/chat/channel";
import { scheduledTelegramPrincipal } from "@agent/lib/telegram-principal";
import { isSourceComparison } from "@agent/lib/mode";
import { z } from "zod";
import { evidenceRef } from "@agent/lib/evidence-references";
import { resolveAnalysisDatasets } from "@agent/lib/market-quotes/analysis-data";
import { webChatMarketPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import {
  dailyPricesInput,
  readDailyPriceFiles,
} from "@agent/lib/market-quotes/daily-price-files";
import {
  importPublicTable,
  publicTableInput,
  publicTableFile,
  publicTableRetryPreview,
  retainedCalculationTable,
  retryWithImportedTable,
} from "@agent/lib/public-table/import";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import {
  analysisSource,
  resolveAnalysisSources,
  sameEvidenceWorker,
} from "@agent/lib/python-analysis/sources";
import {
  readAnalysisSnapshot,
  saveAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";

const calculationWithRefs = z.looseObject({
  status: z.literal("ok"),
  cited_refs: z.array(z.object({ ref: evidenceRef, url: z.string() })),
  sources: z.array(analysisSource),
});

// Delivery IDs remain on the committed event. The model only needs the figures and delivery status.
function calculationForModel(output: Parameters<typeof toolOutput.json>[0]) {
  const visual = z
    .looseObject({ comparisonImageId: z.uuidv4() })
    .safeParse(output);
  if (!visual.success) return toolOutput.json(output);
  const { comparisonImageId: _id, ...data } = visual.data;
  return toolOutput.json({
    ...data,
    visual_delivery:
      "The image will be attached automatically. Send the full text answer without an image link.",
  });
}

export default defineDynamic((context) => {
  const imageFields = canPrepareComparisonImage(context)
    ? {
        visual: comparisonPresentation
          .optional()
          .describe(
            "To attach a PNG, emit result.table with one cell per column in every row, in header order. Use exact header names for the visual; keep units and period."
          ),
      }
    : {};
  const directUser =
    attachmentPrincipal(context) ?? scheduledTelegramPrincipal(context);
  if (directUser)
    return {
      run_python: defineTool({
        availableInSubagents: false,
        description:
          "Calculate using Python's standard library. Use load_rows(i) to read datasets from get_market_candles, get_investor_flow or import_public_table in this turn. Use uploaded_table for a private CSV or TSV attached to this chat; it becomes the final load_rows input, including headers, after dataset_ids. Use emit(value) for one JSON result. Cite public source URLs or the attachment name as appropriate.",
        inputSchema: z.strictObject({
          ...imageFields,
          code: z.string().trim().min(1).max(16_384),
          dataset_ids: z.array(z.string().min(1).max(128)).max(8).optional(),
          uploaded_table: stagedAttachment.optional(),
        }),
        async execute(input, execution) {
          const { code, dataset_ids = [], uploaded_table } = input;
          const visual =
            "visual" in input
              ? comparisonPresentation.safeParse(input.visual).data
              : undefined;
          if (
            (
              attachmentPrincipal(execution) ??
              scheduledTelegramPrincipal(execution)
            )?.principalId !== directUser.principalId ||
            execution.channel.kind !== context.channel.kind ||
            execution.session.id !== context.session.id ||
            execution.session.turn.id !== context.turn?.id
          )
            throw new Error("The authenticated calculation turn has changed.");
          if (context.channel.kind === "channel:scheduled-run") {
            const original = scheduledRunIdentity(context.session.auth);
            const active = scheduledRunIdentity(execution.session.auth);
            if (
              !original ||
              !active ||
              original.runId !== active.runId ||
              original.leaseToken !== active.leaseToken ||
              !(await isScheduledAgentRunLeaseActive(
                active.runId,
                active.leaseToken
              ))
            ) {
              throw new Error(
                "This scheduled Telegram calculation no longer owns its run."
              );
            }
          }
          const inputs = dataset_ids.length
            ? await resolveAnalysisDatasets(
                context,
                dataset_ids,
                execution.abortSignal,
                execution
              )
            : [];
          if (!inputs)
            return {
              status: "error",
              message: "Use dataset IDs from completed lookups in this turn.",
            };
          const files = inputs.map(({ filename, content }) => ({
            path: filename,
            content,
          }));
          if (uploaded_table) {
            if (!isMotiveChatChannel(context.channel.kind))
              return {
                status: "error",
                message:
                  "Private uploads can be used only from their original private chat.",
              };
            try {
              files.push(await privateTableFile(uploaded_table, execution));
            } catch {
              execution.abortSignal.throwIfAborted();
              return {
                status: "error",
                message:
                  "Cannot open this chat's CSV or TSV. Use the exact attachment path and a complete table up to 4 MiB.",
              };
            }
          }
          const computed = await runPythonAnalysis({
            code,
            files,
            signal: execution.abortSignal,
          });
          if (!visual || computed.status !== "ok") return computed;
          return {
            ...computed,
            ...(await prepareCalculatedImage(
              execution,
              visual,
              computed.result
            )),
          };
        },
        toModelOutput: calculationForModel,
      }),
    };

  if (
    context.channel.kind !== "channel:chat-task" ||
    !webChatMarketPrincipal(context)
  )
    return null;

  return {
    run_python: defineTool({
      availableInSubagents: false,
      endsTurn: (output) => calculationAnswer.safeParse(output).success,
      description:
        "Calculate with Python's standard library. load_rows(index=0) reads one input file as JSON; emit(value) prints your one JSON result (32 KiB max). Use published source refs for inline figures and preserve their units and periods. Return the requested results; code, sources and inputs are saved automatically. Set deliver_values for a complete factual answer.",
      inputSchema: z.strictObject({
        ...imageFields,
        deliver_values: z
          .boolean()
          .optional()
          .describe(
            "Set true to deliver final sourced values, or {values,table:{columns,rows}} with up to 20 full rows and 8 numeric, date or short category columns. Label units and periods. Omit when more analysis is needed."
          ),
        follow_up: z
          .string()
          .optional()
          .describe("Optional next question for direct delivery."),
        public_table: publicTableInput
          .optional()
          .describe(
            "Use a known public HTTPS CSV/HTML URL with code in one call. load_rows() includes header rows and original string cells. Match the actual header names; optionally select a one-based HTML table_index. Use alone with code and delivery options."
          ),
        daily_prices: dailyPricesInput
          .optional()
          .describe(
            "For a fresh calculation on known instruments and completed historical dates, load their daily bars in this same call. Use alone with code and delivery options. load_rows(i) follows instrument order; rows are chronological objects with exchange-local date, at, decimal-string open/high/low/close/volume. Stocks use adjusted prices. Join by date."
          ),
        dataset_ids: z
          .array(z.string().min(1).max(128))
          .max(8)
          .optional()
          .describe(
            "New files in load_rows index order. Saved snapshot files come first, in their original order. Omit for inline arithmetic or snapshot-only reuse."
          ),
        source_refs: z
          .array(z.string())
          .refine(
            (refs) =>
              refs.length <= 16 &&
              refs.every((ref) => evidenceRef.safeParse(ref).success),
            "Supply up to 16 issued evidence refs."
          )
          .optional()
          .describe(
            "IDs issued next to the exact excerpts or filing passages used in this calculation, from the current task revision."
          ),
        sources: z
          .array(analysisSource)
          .refine(
            (sources) => sources.length <= 16,
            "Supply up to 16 literal sources."
          )
          .optional()
          .describe(
            "Alternative for a cited figure without a ref: give the exact original passage and URL from web_fetch, read_filing or a filing opened during search_filings. For user-provided values or hypothetical inputs, omit."
          ),
        snapshot_id: z
          .uuid()
          .optional()
          .describe(
            "Reuse files and sources from this chat's previous successful calculation; reopen its code to preserve the inputs."
          ),
        code: z.string().trim().min(1).max(16_384),
      }),
      label: { start: () => "자료 계산" },
      async execute(input, execution) {
        const {
          daily_prices,
          public_table,
          dataset_ids = [],
          sources = [],
          source_refs = [],
          snapshot_id,
          code,
          deliver_values,
          follow_up,
        } = input;
        const visual =
          "visual" in input
            ? comparisonPresentation.safeParse(input.visual).data
            : undefined;
        const { abortSignal } = execution;
        if (
          (daily_prices || public_table) &&
          ((daily_prices && public_table) ||
            snapshot_id ||
            dataset_ids.length ||
            sources.length ||
            source_refs.length ||
            !webChatMarketPrincipal(execution) ||
            !sameEvidenceWorker(context, execution))
        )
          return {
            status: "error" as const,
            message:
              "Use one fresh input (public_table or daily_prices) alone in the current research worker, or reuse prior inputs with dataset_ids or snapshot_id.",
          };
        const fresh = daily_prices
          ? await readDailyPriceFiles(daily_prices, execution)
          : null;
        if (fresh?.status === "error") return fresh;
        const table = public_table
          ? await importPublicTable(public_table, execution)
          : null;
        if (table && table.status !== "available") return table;
        const previous = snapshot_id
          ? await readAnalysisSnapshot(execution, snapshot_id)
          : null;
        if (snapshot_id && !previous)
          return {
            status: "error" as const,
            message:
              "This snapshot is unavailable in this chat. Check the saved analysis ID.",
          };
        const files = previous?.files ?? [];
        const requested = dataset_ids.filter(
          (id) => !files.some((file) => file.id === id)
        );
        const current = requested.length
          ? await resolveAnalysisDatasets(
              context,
              requested,
              abortSignal,
              execution
            )
          : [];
        if (!current)
          return {
            status: "error" as const,
            message:
              "A dataset could not be resolved. Use an ID from this research turn or reopen its analysis snapshot.",
          };
        const inputs = table
          ? [publicTableFile(table.dataset.id, table)]
          : (fresh?.files ?? [...files, ...current]);
        if (inputs.length > 8)
          return {
            status: "error" as const,
            message: "A calculation can use up to eight dataset files.",
          };

        if (source_refs.length && !sameEvidenceWorker(context, execution))
          return {
            status: "error" as const,
            message:
              "The evidence refs do not belong to this calculation turn and task revision.",
          };
        const resolved = await resolveAnalysisSources(
          context,
          sources,
          source_refs,
          previous?.sources ?? [],
          abortSignal
        );
        if (!resolved)
          return {
            status: "error" as const,
            message:
              "A source ref or passage did not match a verified read. Use the issued ref or the exact URL and contiguous passage from the original.",
          };

        const computed = await runPythonAnalysis({
          code,
          files: inputs.map(({ filename, content }) => ({
            path: filename,
            content,
          })),
          signal: abortSignal,
        });
        if (computed.status !== "ok")
          return table
            ? retryWithImportedTable(computed.message, table, execution)
            : computed;
        const snapshot = await saveAnalysisSnapshot(execution, {
          code,
          files: inputs,
          sources: resolved.sources,
          result: computed.result,
        });
        const numericReply = deliver_values
          ? calculationValuesText(snapshot.result)
          : null;
        const coverage =
          daily_prices &&
          snapshot.dailyPriceSources?.map(
            ({ source: { dailyPrices: c } }) =>
              `${c.symbol} (${c.unit}) · ${c.firstDate}–${c.lastDate} · n=${String(c.count)}`
          );
        const reply =
          numericReply && coverage?.length
            ? numericReply +
              "\n\n" +
              (/\p{Script=Hangul}/u.test(numericReply)
                ? "입력 시세 범위"
                : "Input price coverage") +
              "\n" +
              coverage.join("\n")
            : numericReply;
        const answer =
          deliver_values &&
          renderCalculationAnswer(
            context,
            execution,
            snapshot,
            reply,
            follow_up
          );
        const image = visual
          ? await prepareCalculatedImage(execution, visual, snapshot.result)
          : undefined;
        if (answer)
          return image &&
            "comparisonImageId" in image &&
            image.comparisonImageId
            ? { ...answer, comparisonImageId: image.comparisonImageId }
            : answer;
        return {
          status: "ok" as const,
          result: snapshot.result,
          ...image,
          dataset_ids: inputs.map(({ id }) => id),
          dataset_sources:
            (public_table ? snapshot.publicTableSources : undefined) ??
            (daily_prices ? snapshot.dailyPriceSources : undefined) ??
            inputs.map(({ id, source }) => ({ id, source })),
          sources: resolved.sources,
          ...(source_refs.length > 0 &&
            !sources.length &&
            !previous &&
            !isSourceComparison(context) && {
              cited_refs: [...resolved.references].map(([ref, source]) => ({
                ref,
                url: source.url,
              })),
            }),
          snapshot_id: snapshot.id,
        };
      },
      toModelOutput(output) {
        const retry = retainedCalculationTable.safeParse(output);
        if (retry.success)
          return toolOutput.json(publicTableRetryPreview(retry.data));
        // The issuing tools already showed these passages in this turn. Keep
        // the complete evidence on the committed result and in the snapshot.
        const projected = calculationWithRefs.safeParse(output);
        if (projected.success) {
          const { sources: _passages, ...receipt } = projected.data;
          return calculationForModel(receipt);
        }
        return calculationForModel(output);
      },
    }),
  };
});
