import { createHash } from "node:crypto";

export function datasetId(
  sessionId: string,
  callId: string,
  instrument?: string
) {
  return (
    "ds_" +
    createHash("sha256")
      .update(
        JSON.stringify(
          instrument ? [sessionId, callId, instrument] : [sessionId, callId]
        )
      )
      .digest("hex")
      .slice(0, 24)
  );
}
