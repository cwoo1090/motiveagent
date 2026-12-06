import { calls, type CallObservation } from "eve/events";
import {
  defineDynamic,
  defineTool,
  toolOutput,
  type ToolContext,
} from "eve/tools";
import { webFetch } from "eve/tools/web_fetch";
import { z } from "zod";
import {
  issueEvidence,
  issuedEvidence,
  visibleEvidenceRefs,
} from "@agent/lib/evidence-references";
import {
  evidenceQuestionsSchema,
  questionMatchesSchema,
} from "@agent/lib/evidence-questions";
import { readReferencedOutputs } from "@agent/lib/python-analysis/call-outputs";
import { isSourceComparison } from "@agent/lib/mode";
import { webEvidence } from "@agent/lib/web-evidence";
import {
  workerFetchScope,
  workerFetchScopeSchema,
} from "@agent/lib/worker-fetch-scope";
const outputSchema = z.strictObject({
  content: z.string(),
  contentType: z.string(),
  truncated: z.boolean(),
  url: z.string(),
  focus: z.string().optional(),
  questions: evidenceQuestionsSchema.optional(),
});

const inputSchema = z.strictObject({
  url: z.url().refine((url) => new URL(url).protocol === "https:"),
  focus: z.string().trim().min(1).max(400).optional(),
  questions: evidenceQuestionsSchema
    .optional()
    .describe(
      "Separate evidence needs for the same page, in the source language. Omit focus when using this list."
    ),
  format: z.enum(["markdown", "text", "html"]).optional(),
  timeout: z.number().positive().optional(),
});

function chooseEvidenceRequest(input: {
  focus?: string;
  questions?: string[];
}) {
  return !(input.focus && input.questions);
}

const webSelection = issuedEvidence.extend({
  matchedFocus: z.boolean(),
  questionMatches: questionMatchesSchema.optional(),
});

function selectWorkerEvidence(
  page: z.infer<typeof outputSchema>,
  context: ToolContext
) {
  const worker = workerFetchScope(context);
  if (!worker) return {};
  const selected = webEvidence(page, page.focus);
  return {
    fetchScope: worker,
    evidence: {
      ...issueEvidence(
        context,
        selected.excerpts.map((text) => [text])
      ),
      matchedFocus: selected.matchedFocus,
      ...(selected.questionMatches && {
        questionMatches: selected.questionMatches,
      }),
    },
  };
}

function visiblePage(
  page: z.infer<typeof outputSchema> & {
    evidence?: z.infer<typeof webSelection>;
  }
) {
  if (!page.evidence) return webEvidence(page, page.focus);
  const { evidence } = page;
  return {
    url: page.url,
    sourceTruncated: page.truncated,
    matchedFocus: evidence.matchedFocus,
    excerpts: evidence.groups.flat(),
    ...(evidence.questionMatches && {
      questionMatches: evidence.questionMatches,
    }),
    evidence_refs: visibleEvidenceRefs(evidence),
  };
}

async function fetchFreshPage(
  { focus, questions, format, ...input }: z.infer<typeof inputSchema>,
  context: ToolContext
) {
  const page = outputSchema.parse(
    await webFetch.execute(
      { ...input, format: format === "text" ? "text" : "markdown" },
      context
    )
  );
  // eve encodes a non-2xx response as a status line followed by the error body.
  const httpStatus =
    /^Request failed with status code: ([345]\d{2})(?:\n\n|$)/u.exec(
      page.content
    )?.[1];
  if (httpStatus) {
    throw new Error(
      `Source returned HTTP ${httpStatus}. Verify the claim using another public source.`
    );
  }
  const read = {
    ...page,
    ...(focus && { focus }),
    ...(questions && { questions }),
  };
  return { ...read, ...selectWorkerEvidence(read, context) };
}

const fetchPage = defineTool({
  ...webFetch,
  description:
    "Read a public HTTPS page. Reuse prior evidence and request the remaining independent facts together with questions, using terms in the source language. For a single lookup use focus. Each question points to candidate excerpts; an empty match leaves the question unresolved.",
  inputSchema: inputSchema.refine(
    chooseEvidenceRequest,
    "Use either focus or questions."
  ),
  outputSchema: outputSchema.extend({
    fetchScope: workerFetchScopeSchema.optional(),
    evidence: webSelection.optional(),
  }),
  execute: fetchFreshPage,
  toModelOutput(output) {
    return toolOutput.json(visiblePage(output));
  },
});

const workerInput = inputSchema
  .extend({
    reuseFetchedPage: z
      .boolean()
      .optional()
      .describe(
        "Set true to reread the same page already fetched in this task with a new focus. Omit when you need fresh content."
      ),
  })
  .refine(chooseEvidenceRequest, "Use either focus or questions.");
const workerOutput = outputSchema.extend({
  fetchScope: workerFetchScopeSchema.optional(),
  evidence: webSelection.optional(),
  reusedFetchedPage: z.literal(true).optional(),
  originalFetchCallId: z.string().min(1).optional(),
});

function previousPageCall(
  prior: CallObservation[],
  input: z.infer<typeof inputSchema>
) {
  for (const call of prior) {
    if (!call.outcome) continue;
    const previous = workerInput.safeParse(call.input);
    if (!previous.success) break;
    if (
      previous.data.url === input.url &&
      (previous.data.format ?? "markdown") === (input.format ?? "markdown") &&
      (previous.data.timeout ?? 30) === (input.timeout ?? 30)
    ) {
      return call.outcome === "completed" ? call : undefined;
    }
  }
  return undefined;
}

export default defineDynamic((context) => {
  const scope = workerFetchScope(context);
  const turnId = context.turn?.id;
  if (!scope || !turnId || isSourceComparison(context))
    return { web_fetch: fetchPage };
  const sessionId = context.session.id;
  const priorCalls = calls(context.view, {
    kind: "tool",
    name: "web_fetch",
    turnId,
  }).toReversed();
  return {
    web_fetch: defineTool({
      ...fetchPage,
      inputSchema: workerInput,
      outputSchema: workerOutput,
      async execute({ reuseFetchedPage, ...input }, execution) {
        // A steer may replace the worker's assignment within one turn.
        const activeScope = workerFetchScope(execution);
        if (
          reuseFetchedPage &&
          activeScope?.taskId === scope.taskId &&
          activeScope.revision === scope.revision &&
          execution.session.id === sessionId &&
          execution.session.turn.id === turnId
        ) {
          const call = previousPageCall(priorCalls, input);
          if (call) {
            // Only the most recent matching call is eligible. Recover its
            // committed result when Eve omitted a large page from the view.
            const original =
              call.output ??
              (
                await readReferencedOutputs(
                  sessionId,
                  turnId,
                  [call],
                  execution.abortSignal
                )
              ).get(call.callId);
            const page = workerOutput.safeParse(original);
            if (
              page.success &&
              (!page.data.reusedFetchedPage || page.data.originalFetchCallId) &&
              !page.data.truncated &&
              page.data.content.trim() &&
              page.data.url === input.url &&
              page.data.fetchScope?.taskId === activeScope.taskId &&
              page.data.fetchScope.revision === activeScope.revision
            ) {
              const reused = {
                url: page.data.url,
                content: page.data.content,
                contentType: page.data.contentType,
                truncated: page.data.truncated,
                ...(input.focus && { focus: input.focus }),
                ...(input.questions && { questions: input.questions }),
                reusedFetchedPage: true as const,
                originalFetchCallId:
                  page.data.originalFetchCallId ?? call.callId,
              };
              return { ...reused, ...selectWorkerEvidence(reused, execution) };
            }
          }
        }
        return fetchFreshPage(input, execution);
      },
      toModelOutput(page) {
        return toolOutput.json({
          ...visiblePage(page),
          ...(page.reusedFetchedPage && { reusedFetchedPage: true }),
        });
      },
    }),
  };
});
