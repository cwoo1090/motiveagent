import { createHash } from "node:crypto";
import type { ToolContext } from "eve/tools";
import { z } from "zod";

export const evidenceRef = z.string().regex(/^ev_[a-f0-9]{16}_[1-9]\d{0,3}$/u);
export const issuedEvidence = z.object({
  prefix: z.string().regex(/^ev_[a-f0-9]{16}_$/u),
  groups: z
    .array(
      z
        .array(z.string().min(1).max(1_400))
        .min(1)
        .refine(
          (group) =>
            group.reduce((size, passage) => size + passage.length, 0) <= 1_400
        )
    )
    .max(4),
});

export function evidenceRefPrefix(sessionId: string, callId: string) {
  const key = createHash("sha256")
    .update(JSON.stringify([sessionId, callId]))
    .digest("hex")
    .slice(0, 16);
  return `ev_${key}_`;
}

// Selection belongs to the committed tool call. Keeping these few short,
// contiguous passages makes replay independent of later ranker changes.
export function issueEvidence(context: ToolContext, groups: string[][]) {
  return {
    prefix: evidenceRefPrefix(context.session.id, context.callId),
    groups,
  };
}

function refAt(prefix: string, position: number) {
  return prefix + String(position);
}

export function visibleEvidenceRefs(evidence: z.infer<typeof issuedEvidence>) {
  let ordinal = 0;
  return evidence.groups.map((group) =>
    group.map(() => refAt(evidence.prefix, ++ordinal))
  );
}

// The caller authenticates the task revision and the successful source tool
// first. A key from another session or another read cannot be resolved here.
export function readEvidenceReferences(
  sessionId: string,
  callId: string,
  url: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- The optional field in a historical tool receipt is decoded here.
  metadata: unknown
) {
  const evidence = issuedEvidence.safeParse(metadata).data;
  if (!evidence || evidence.prefix !== evidenceRefPrefix(sessionId, callId))
    return [];
  let ordinal = 0;
  return evidence.groups.flatMap((group) =>
    group.map((passage) => ({
      ref: refAt(evidence.prefix, ++ordinal),
      url,
      passage,
    }))
  );
}
