import { calls } from "eve/events";
import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";
import {
  evidenceDocumentKey,
  matchComparisonPassage,
} from "@agent/lib/comparison-evidence";
import {
  evidenceRefPrefix,
  issuedEvidence,
  readEvidenceReferences,
} from "@agent/lib/evidence-references";
import { documentReadByCall } from "@agent/lib/filings/filing-evidence";
import { filingPassageRuns } from "@agent/lib/filings/passage-runs";
import {
  workerFetchScope,
  workerFetchScopeSchema,
} from "@agent/lib/worker-fetch-scope";
import { readReferencedOutputs } from "./call-outputs";

const originalUrl = z.url({ protocol: /^https$/u }).max(2_048);

export const analysisSource = z
  .strictObject({
    url: z.string(),
    passage: z.string().trim(),
  })
  .refine(
    ({ url, passage }) =>
      originalUrl.safeParse(url).success &&
      passage.length > 0 &&
      passage.length <= 1_400,
    {
      message:
        "Provide an original HTTPS URL and a contiguous original passage up to 1400 characters.",
    }
  );

type Source = z.infer<typeof analysisSource>;
const fetchedPage = z.object({
  url: z.url({ protocol: /^https$/u }),
  content: z.string(),
  fetchScope: workerFetchScopeSchema,
  evidence: issuedEvidence.optional(),
});

// A captured dynamic view may have been superseded by a steer. Bind issued
// references to the current executor before opening any persisted evidence.
export function sameEvidenceWorker(
  context: DynamicContext,
  execution: ToolContext
) {
  const scope = workerFetchScope(context);
  const current = workerFetchScope(execution);
  const owner = context.session.auth.current;
  const executor = execution.session.auth.current;
  return Boolean(
    scope &&
    current &&
    owner &&
    executor &&
    owner.principalId === executor.principalId &&
    owner.attributes.workspaceId === executor.attributes.workspaceId &&
    scope.taskId === current.taskId &&
    scope.revision === current.revision &&
    context.turn?.id === execution.session.turn.id &&
    context.session.id === execution.session.id
  );
}

// Only committed original reads in the current revision may issue refs. A
// prior snapshot carries its verified literals, never the old worker’s IDs.
export async function resolveAnalysisSources(
  context: DynamicContext,
  claims: Source[],
  refs: string[],
  previous: Source[],
  signal: AbortSignal
) {
  const references = new Map<string, Source>();
  if (!claims.length && !refs.length) return { sources: previous, references };
  const turnId = context.turn?.id;
  const scope = workerFetchScope(context);
  if (!turnId || !scope) return undefined;

  const ledger = new Map<string, Source[]>();
  function add(url: string, passage: string) {
    const key = evidenceDocumentKey(url);
    if (!key) return;
    const existing = ledger.get(key) ?? [];
    existing.push({ url, passage: passage.normalize("NFC") });
    ledger.set(key, existing);
  }
  function collect(
    callId: string,
    url: string,
    evidence: z.infer<typeof issuedEvidence> | undefined
  ) {
    if (!refs.length || !evidenceDocumentKey(url)) return;
    for (const entry of readEvidenceReferences(
      context.session.id,
      callId,
      url,
      evidence
    )) {
      if (refs.includes(entry.ref))
        references.set(entry.ref, { url: entry.url, passage: entry.passage });
    }
  }
  for (const source of previous) add(source.url, source.passage);

  const reads = calls(context.view, { kind: "tool", turnId }).filter(
    (call) =>
      call.outcome === "completed" &&
      ["web_fetch", "read_filing", "search_filings"].includes(call.name) &&
      (claims.length > 0 ||
        refs.some((ref) =>
          ref.startsWith(evidenceRefPrefix(context.session.id, call.callId))
        ))
  );
  const original = await readReferencedOutputs(
    context.session.id,
    turnId,
    reads.filter((call) => call.output === undefined),
    signal
  );
  for (const call of reads) {
    const output = call.output ?? original.get(call.callId);
    if (call.name === "web_fetch") {
      const page = fetchedPage.safeParse(output).data;
      if (
        page?.fetchScope.taskId === scope.taskId &&
        page.fetchScope.revision === scope.revision
      ) {
        if (claims.length) add(page.url, page.content);
        collect(call.callId, page.url, page.evidence);
      }
    } else {
      const document = documentReadByCall({ ...call, output });
      if (
        document?.fetchScope?.taskId !== scope.taskId ||
        document.fetchScope.revision !== scope.revision
      )
        continue;
      if (claims.length) {
        for (const passage of document.passages.flatMap(filingPassageRuns)) {
          add(document.url, passage);
          if (document.documentUrl !== document.url)
            add(document.documentUrl, passage);
        }
      }
      collect(call.callId, document.documentUrl, document.evidence);
    }
  }

  const sources = [...previous];
  for (const source of [
    ...refs.map((ref) => references.get(ref)),
    ...claims.map((claim) => matchComparisonPassage(ledger, claim)),
  ]) {
    if (!source) return undefined;
    if (
      !sources.some(
        ({ url, passage }) => url === source.url && passage === source.passage
      )
    )
      sources.push(source);
  }
  return { sources, references };
}
