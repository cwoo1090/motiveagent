import { setTimeout as delay } from "node:timers/promises";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { readRetainedDartFiling } from "@db/services/retained-dart-filing";
import { env } from "@shared/environment";
import { filingDocumentSchema } from "./filing-evidence";
import { selectDartPassages } from "./opendart-passages";

const pending = new Map<string, ReturnType<typeof readRetainedDartFiling>>();

// Row snapshots omit sections of the original filing. Fall back to the
// official original whenever any requested term is missing in the excerpts.
function coversFocus(focus: string | undefined, passages: readonly string[]) {
  if (!focus?.trim()) return true;
  const terms =
    focus
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const rows = passages.map((row) => row.normalize("NFKC").toLowerCase());
  return (
    terms.length > 0 &&
    terms.every((term) =>
      rows.some(
        (row) =>
          row.includes(term) ||
          (/[가-힣]/u.test(term) && row.replace(/\s+/gu, "").includes(term))
      )
    )
  );
}

export async function lookupRetainedDartDocument(
  {
    receiptId,
    focus,
    questions,
  }: { receiptId: string; focus?: string; questions?: readonly string[] },
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  if (env.MOTIVE_DART_RESEARCH !== "1" || !/^\d{14}$/u.test(receiptId))
    return null;
  const namespace = runtimePersonalNoteNamespace();
  const key = JSON.stringify([namespace, receiptId]);
  let lookup = pending.get(key);
  if (!lookup) {
    // A slow replica must not occupy more than a few pooled read connections
    // or delay independent calls to OpenDART. Coalesce simultaneous reads.
    if (pending.size >= 4) return null;
    lookup = readRetainedDartFiling(namespace, receiptId)
      .catch(() => null)
      .finally(() => pending.delete(key));
    pending.set(key, lookup);
  }
  const timer = new AbortController();
  try {
    const snapshot = await Promise.race([
      lookup,
      delay(200, null, {
        signal: signal ? AbortSignal.any([timer.signal, signal]) : timer.signal,
        ref: false,
      }),
    ]);
    signal?.throwIfAborted();
    if (!snapshot) return null;
    const { document, retrievedAt } = snapshot;
    const {
      passages,
      coversFocus: coversQuestions,
      questionMatches,
    } = selectDartPassages(document.passages, focus, questions);
    if (
      !passages.length ||
      (questions?.length ? !coversQuestions : !coversFocus(focus, passages))
    )
      return null;
    const checked = filingDocumentSchema.safeParse({
      receiptId,
      url: document.url,
      documentUrl: document.documentUrl,
      retrievedAt,
      source: "dart_viewer",
      matchedFocus: true,
      ...(questionMatches && { questionMatches }),
      passages,
      truncated: true,
    });
    return checked.success ? checked.data : null;
  } finally {
    timer.abort();
  }
}
