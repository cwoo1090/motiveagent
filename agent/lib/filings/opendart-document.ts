import { dartLandingUrl, readPublicDartViewer } from "./dart";
import {
  cachedDartReceipt,
  type DartReceiptSource,
} from "./dart-receipt-cache";
import { openDartBytes, OpenDartError } from "./opendart-http";
import { dartDocumentBlocks, selectDartPassages } from "./opendart-passages";
import { readOpenDartXml } from "./opendart-zip";

const indexes = new WeakMap<
  DartReceiptSource,
  ReturnType<typeof dartDocumentBlocks>
>();

async function loadOriginal(
  receiptId: string,
  existingViewer?: DartReceiptSource
): Promise<DartReceiptSource | null> {
  try {
    const bytes = await openDartBytes(
      "document.xml",
      { rcept_no: receiptId },
      12 * 1024 * 1024
    );
    const text = await readOpenDartXml(
      bytes,
      receiptId + ".xml",
      24 * 1024 * 1024
    );
    return {
      text,
      source: "opendart",
      documentUrl: dartLandingUrl(receiptId),
      retrievedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof OpenDartError && error.status === "014") {
      const viewer = existingViewer ?? (await readPublicDartViewer(receiptId));
      return viewer && { ...viewer, archiveUnavailable: true };
    }
    throw error;
  }
}

export async function readOpenDartDocument({
  receiptId,
  focus,
  questions,
}: {
  receiptId: string;
  focus?: string;
  questions?: readonly string[];
}) {
  if (!/^\d{14}$/u.test(receiptId))
    throw new Error("A DART receipt must have 14 decimal digits.");
  let source = await cachedDartReceipt(receiptId, () =>
    loadOriginal(receiptId)
  );
  if (!source)
    throw new Error(
      "No OpenDART original or supported official viewer was available for this receipt."
    );
  let selection = excerpts(source, focus, questions);
  if (
    source.source === "dart_viewer" &&
    !source.archiveUnavailable &&
    (focus || questions?.length) &&
    !selection.coversFocus
  ) {
    // A viewer snapshot used by automatic supply-contract research may omit
    // facts in the full original. Keep the two verified representations apart.
    const viewer = source;
    const original = await cachedDartReceipt(receiptId + "#original", () =>
      loadOriginal(receiptId, viewer)
    );
    if (original) {
      source = original;
      selection = excerpts(original, focus, questions);
    }
  }
  const { passages, matched, truncated } = selection;
  if (!passages.length)
    throw new Error("No readable passages in the official filing.");
  return {
    receiptId,
    url: dartLandingUrl(receiptId),
    documentUrl: source.documentUrl,
    retrievedAt: source.retrievedAt,
    source: source.source,
    matchedFocus: matched,
    ...(selection.questionMatches && {
      questionMatches: selection.questionMatches,
    }),
    passages,
    truncated,
  };
}

function excerpts(
  source: DartReceiptSource,
  focus?: string,
  questions?: readonly string[]
) {
  let index = indexes.get(source);
  if (!index) {
    index = dartDocumentBlocks(source.text);
    indexes.set(source, index);
  }
  const selection = selectDartPassages(index.blocks, focus, questions);
  return { ...selection, truncated: selection.truncated || index.truncated };
}
