export interface DartReceiptSource {
  text: string;
  documentUrl: string;
  retrievedAt: string;
  source: "opendart" | "dart_viewer";
  archiveUnavailable?: boolean;
}

const bodies = new Map<
  string,
  { value: DartReceiptSource; expires: number; bytes: number }
>();
const pending = new Map<string, Promise<DartReceiptSource | null>>();
const maxBytes = 24 * 1024 * 1024;
let bytes = 0;

// Only public, receipt-identified original bodies are shared. Rank passages
// per request after lookup; no user's query or search result enters this cache.
export async function cachedDartReceipt(
  receiptId: string,
  load: () => Promise<DartReceiptSource | null>
) {
  const cached = bodies.get(receiptId);
  if (cached) {
    bodies.delete(receiptId);
    if (cached.expires > Date.now()) {
      bodies.set(receiptId, cached);
      return cached.value;
    }
    bytes -= cached.bytes;
  }
  const inflight = pending.get(receiptId);
  if (inflight) return inflight;
  if (pending.size >= 8)
    throw new Error("DART document readers are busy. Retry shortly.");
  const request = load()
    .then((value) => {
      if (!value) return null;
      const size = Buffer.byteLength(value.text);
      if (size <= maxBytes) {
        for (const [id, older] of bodies) {
          if (bodies.size < 16 && bytes + size <= maxBytes) break;
          bytes -= older.bytes;
          bodies.delete(id);
        }
        bodies.set(receiptId, {
          value,
          bytes: size,
          expires: Date.now() + 30 * 60_000,
        });
        bytes += size;
      }
      return value;
    })
    .finally(() => pending.delete(receiptId));
  pending.set(receiptId, request);
  return request;
}
