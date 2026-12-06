import type { CallObservation } from "eve/events";
import { z } from "zod";
import {
  evidenceQuestionsSchema,
  questionMatchesSchema,
} from "@agent/lib/evidence-questions";
import { issuedEvidence } from "@agent/lib/evidence-references";
import { workerFetchScopeSchema } from "@agent/lib/worker-fetch-scope";

export const filingDocumentSchema = z
  .object({
    receiptId: z.string().regex(/^\d{14}$/u),
    url: z.url().max(2_048),
    documentUrl: z.url().max(2_048),
    retrievedAt: z.iso.datetime({ offset: true }),
    filingDate: z.iso.date().optional(),
    source: z.enum(["opendart", "dart_viewer"]),
    matchedFocus: z.boolean().optional(),
    questionMatches: questionMatchesSchema.optional(),
    passages: z.array(z.string().min(1).max(1_400)).min(1).max(4),
    truncated: z.boolean(),
    fetchScope: workerFetchScopeSchema.optional(),
    evidence: issuedEvidence.optional(),
  })
  .refine(
    ({ questionMatches, passages }) =>
      questionMatches?.every(
        ({ passageIndexes }) =>
          passageIndexes.every((i) => i < passages.length) &&
          new Set(passageIndexes).size === passageIndexes.length
      ) ?? true,
    "Question references must point to distinct returned passages."
  )
  .refine(({ receiptId, url, documentUrl }) => {
    if (url !== `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`)
      return false;
    if (documentUrl === url) return true;
    const viewer = URL.parse(documentUrl);
    if (
      viewer?.origin !== "https://dart.fss.or.kr" ||
      viewer.pathname !== "/report/viewer.do" ||
      viewer.username ||
      viewer.password ||
      viewer.hash ||
      viewer.searchParams.get("rcpNo") !== receiptId ||
      !/^\d+$/u.test(viewer.searchParams.get("dcmNo") ?? "")
    )
      return false;
    for (const [name, value] of viewer.searchParams) {
      if (viewer.searchParams.getAll(name).length !== 1) return false;
      if (name === "dtd" && /^[\w.-]+$/u.test(value)) continue;
      if (
        !["rcpNo", "dcmNo", "eleId", "offset", "length"].includes(name) ||
        !/^\d+$/u.test(value)
      )
        return false;
    }
    return true;
  }, "A filing citation must point to the same public DART receipt.");

const requestedSearchRead = z
  .object({
    readFocus: z.string().trim().min(1).max(400).optional(),
    questions: evidenceQuestionsSchema.optional(),
    page: z.literal(1).optional(),
  })
  .refine(
    ({ readFocus, questions }) => Boolean(readFocus) !== Boolean(questions)
  );
const uniqueSearchRead = z.object({
  status: z.literal("ok"),
  page: z.literal(1),
  totalCount: z.literal(1),
  totalPages: z.literal(1),
  nextPage: z.null(),
  items: z.tuple([
    z.object({
      receiptId: z.string(),
      url: z.string(),
      filingDate: z.iso.date().optional(),
    }),
  ]),
  document: filingDocumentSchema,
});

export function matchesRequestedQuestions(
  questions: readonly string[] | undefined,
  document: z.infer<typeof filingDocumentSchema>
) {
  const matches = document.questionMatches;
  if (questions === undefined) return matches === undefined;
  return (
    matches?.length === questions.length &&
    questions.every((question, index) => matches[index]?.question === question)
  );
}

// The server may open one receipt as part of a search. A result row or a
// single hit on a later page never proves that its original was opened.
export function documentReadBySearch(
  input: CallObservation["input"],
  output: CallObservation["output"],
  scope?: z.infer<typeof workerFetchScopeSchema>
) {
  const request = requestedSearchRead.safeParse(input);
  if (!request.success) return null;
  const result = uniqueSearchRead.safeParse(output);
  if (!result.success) return null;
  const {
    items: [row],
    document,
  } = result.data;
  if (
    row.receiptId !== document.receiptId ||
    row.url !== document.url ||
    (document.filingDate !== undefined &&
      document.filingDate !== row.filingDate) ||
    !matchesRequestedQuestions(request.data.questions, document) ||
    (scope &&
      (scope.taskId !== document.fetchScope?.taskId ||
        scope.revision !== document.fetchScope.revision))
  )
    return null;
  return document;
}

const readInput = z.object({
  receiptId: z.string(),
  questions: evidenceQuestionsSchema.optional(),
});

/** Only an executed tool may attest to opening a particular receipt. */
export function documentReadByCall(call: CallObservation) {
  if (call.kind !== "tool" || call.outcome !== "completed" || !call.endedAt)
    return null;
  if (call.name === "search_filings")
    return documentReadBySearch(call.input, call.output);
  if (call.name !== "read_filing") return null;
  const input = readInput.safeParse(call.input);
  const result = filingDocumentSchema.safeParse(call.output);
  return input.success &&
    result.success &&
    input.data.receiptId === result.data.receiptId &&
    matchesRequestedQuestions(input.data.questions, result.data)
    ? result.data
    : null;
}
