import {
  invitedTelegramPrincipal,
  scheduledTelegramPrincipal,
} from "@agent/lib/telegram-principal";
import {
  defineDynamic,
  defineTool,
  toolOutput,
  type ToolContext,
} from "eve/tools";
import { z } from "zod";
import {
  issueEvidence,
  visibleEvidenceRefs,
} from "@agent/lib/evidence-references";
import { boundedSourcePassage } from "@agent/lib/evidence-boundary";
import { filingPassageRuns } from "@agent/lib/filings/passage-runs";
import { evidenceQuestionsSchema } from "@agent/lib/evidence-questions";
import { deliveredText } from "@agent/lib/content-text";
import { previousTurnReadFiling } from "@agent/lib/filings/recent-read";
import {
  filingDocumentSchema,
  matchesRequestedQuestions,
} from "@agent/lib/filings/filing-evidence";
import { readOpenDartDocument } from "@agent/lib/filings/opendart-document";
import {
  cachedFilingDate,
  dartFilingSearchSchema,
  searchDartFilings,
} from "@agent/lib/filings/opendart-search";
import { lookupRetainedDartDocument } from "@agent/lib/filings/retained-dart-document";
import { resolveModeValue } from "@agent/lib/mode";
import { onDemandInChat } from "@agent/lib/chat-tools";
import { workerFetchScope } from "@agent/lib/worker-fetch-scope";
import { env } from "@shared/environment";

const focusSchema = z.string().trim().min(1).max(400);
const questionsInput = evidenceQuestionsSchema
  .optional()
  .describe(
    "Distinct remaining evidence needs in the source language. Use short descriptive terms for each. Leave out facts already verified."
  );
const receiptInput = z
  .strictObject({
    receiptId: z.string().regex(/^\d{14}$/u),
    focus: focusSchema.optional(),
    questions: questionsInput,
  })
  .refine(
    (input) => !(input.focus && input.questions),
    "Use either focus or questions."
  );

async function readDocument(
  input: z.infer<typeof receiptInput>,
  ctx: ToolContext,
  filingDate = cachedFilingDate(input.receiptId)
) {
  ctx.abortSignal.throwIfAborted();
  const result =
    (await lookupRetainedDartDocument(input, ctx.abortSignal)) ??
    (await readOpenDartDocument(input));
  ctx.abortSignal.throwIfAborted();
  const scope = workerFetchScope(ctx);
  const document = filingDocumentSchema.parse({
    ...result,
    ...(filingDate && { filingDate }),
    ...(scope && { fetchScope: scope }),
  });
  if (!matchesRequestedQuestions(input.questions, document)) {
    throw new Error(
      "Filing evidence does not correspond to the requested questions."
    );
  }
  return scope
    ? {
        ...document,
        evidence: issueEvidence(ctx, document.passages.map(filingPassageRuns)),
      }
    : document;
}

// A DART passage can contain several disjoint source runs with the same
// section title. Give only these refs a short verbatim locator beside their
// ids. The original passages remain the sole source text for citation.
function filingRefDisplay(
  evidence: NonNullable<z.infer<typeof filingDocumentSchema>["evidence"]>
) {
  const refs = visibleEvidenceRefs(evidence);
  const anchors: Record<string, string> = {};
  let remaining = 12;
  for (const [index, group] of evidence.groups.entries()) {
    if (group.length < 2) continue;
    for (const [ordinal, run] of group.entries()) {
      const ref = refs[index]?.[ordinal];
      if (!ref || !remaining) continue;
      const lines = run.split("\n").filter((line) => line.trim());
      const row = lines.find((line) =>
        /\|\s*[(+−-]?\p{Sc}?\s*\d[\d,.]*(?:[%％])?\)?\s*(?:\||$)/u.test(line)
      );
      const line = row ?? lines.at(-1);
      if (!line) continue;
      const anchor = boundedSourcePassage(line, 0, 64).text;
      if (anchor) {
        anchors[ref] = anchor;
        remaining--;
      }
    }
  }
  return {
    evidence_refs: refs,
    ...(Object.keys(anchors).length && { evidence_ref_anchors: anchors }),
  };
}

function visibleDocument(document: z.infer<typeof filingDocumentSchema>) {
  const {
    receiptId,
    url,
    documentUrl,
    filingDate,
    retrievedAt,
    source,
    matchedFocus,
    questionMatches,
    passages,
    truncated,
  } = document;
  return {
    receiptId,
    url,
    documentUrl,
    ...(filingDate && { filingDate }),
    retrievedAt,
    source,
    passages,
    ...(document.evidence && filingRefDisplay(document.evidence)),
    truncated,
    ...(questionMatches && { questionMatches }),
    ...(matchedFocus !== undefined && { matchedFocus }),
  };
}

const search = defineTool({
  description:
    "Find official Korean DART filings by issuer, filing date and type. To read a unique hit in the same call use readFocus for one objective or questions for several independent evidence needs. A counterparty can appear in another issuer's filing.",
  inputSchema: dartFilingSearchSchema
    .extend({
      readFocus: focusSchema
        .optional()
        .describe(
          "Evidence to read on a unique receipt. Specify the requested field and the value, scope or comparison needed to answer. Omit for list-only requests."
        ),
      questions: questionsInput,
    })
    .refine(
      (input) => !(input.readFocus && input.questions),
      "Use either readFocus or questions."
    ),
  async execute({ readFocus, questions, ...query }, context) {
    context.abortSignal.throwIfAborted();
    const page = await searchDartFilings(query);
    context.abortSignal.throwIfAborted();
    if (
      !(readFocus || questions) ||
      page.status !== "ok" ||
      page.page !== 1 ||
      page.totalCount !== 1 ||
      page.items.length !== 1
    )
      return page;
    const receipt = page.items[0];
    if (!receipt) return page;
    try {
      return {
        ...page,
        document: await readDocument(
          {
            receiptId: receipt.receiptId,
            focus: readFocus,
            ...(questions && { questions }),
          },
          context,
          receipt.filingDate
        ),
      };
    } catch {
      context.abortSignal.throwIfAborted();
      // Discovery succeeded even when this particular original is unavailable.
      return { ...page, readStatus: "unavailable" as const };
    }
  },
  toModelOutput(result) {
    if ("document" in result) {
      return toolOutput.json({
        ...result,
        document: visibleDocument(result.document),
      });
    }
    return toolOutput.json(result);
  },
});

const read = defineTool({
  description:
    "Read one official Korean filing. Batch distinct evidence needs in questions. questionMatches points to zero-based candidate passages. Check the original rows, period and units. An empty list means no excerpt was selected for that need. Cite the public link.",
  inputSchema: receiptInput,
  outputSchema: filingDocumentSchema,
  execute: (input, ctx) => readDocument(input, ctx),
  toModelOutput: (result) => toolOutput.json(visibleDocument(result)),
});

export default defineDynamic((context) => {
  const caller = context.session.auth.current ?? context.session.auth.initiator;
  if (!env.DART_API_KEY || caller?.principalType !== "user") return null;
  const web = context.channel.kind === "channel:eve";
  const telegram = Boolean(invitedTelegramPrincipal(context));
  const allowed = resolveModeValue(context, {
    interactive: web || telegram,
    "chat-task-worker": true,
    "scheduled-worker":
      context.session.auth.current?.attributes.conversationChannel === "eve" ||
      Boolean(scheduledTelegramPrincipal(context)),
  });
  if (!allowed) return null;
  // Filing-specific turns can start immediately. Other interactive requests can
  // discover these tools without putting both schemas in every model request.
  const question = context.turn ? deliveredText(context.turn.input) : "";
  if (
    (web || telegram) &&
    !/공시|금감원|사업보고서|반기보고서|분기보고서|증권신고서|재무제표|단일판매|공급계약|전자공시|\b(?:open)?dart\b|\b\d{14}\b/iu.test(
      question
    )
  ) {
    const recent =
      context.turn &&
      previousTurnReadFiling(context.view, context.turn.id, caller.principalId);
    return {
      search_filings: onDemandInChat(context, search),
      read_filing: recent ? read : onDemandInChat(context, read),
    };
  }
  return { search_filings: search, read_filing: read };
});
