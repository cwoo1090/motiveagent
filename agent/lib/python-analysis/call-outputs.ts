import type { CallObservation } from "eve/events";
import { sessions } from "eve/server";

// Eve keeps large call outputs in the committed stream and leaves an outputRef
// in the dynamic view. Read that immutable snapshot, not a fresh market quote.
export async function readReferencedOutputs(
  sessionId: string,
  turnId: string,
  referenced: CallObservation[],
  signal: AbortSignal
) {
  const missing = new Set(referenced.map((call) => call.callId));
  const outputs = new Map<string, CallObservation["output"]>();
  if (missing.size === 0) return outputs;
  for await (const event of sessions
    .attach(sessionId)
    .stream({ startIndex: 0, follow: false, signal })) {
    if (
      event.type === "call.settled" &&
      event.scope?.turnId === turnId &&
      event.data.outcome === "completed" &&
      missing.delete(event.data.callId)
    ) {
      outputs.set(event.data.callId, event.data.output);
      if (missing.size === 0) break;
    }
  }
  return outputs;
}
