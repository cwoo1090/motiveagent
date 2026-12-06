import { browserInputLifetimeMs } from "@shared/browser/live-view";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { getInstallationSecrets } from "@db/services/installation-secrets";
import { browserInputHandoffSchema } from "./completion";

type BrowserInputHandoff = z.infer<typeof browserInputHandoffSchema>;

export async function issueBrowserInputHandoff(
  sessionId: string,
  request: Omit<BrowserInputHandoff, "expiresAt" | "signature">
) {
  const handoff = {
    ...request,
    expiresAt: Date.now() + browserInputLifetimeMs,
  };
  return browserInputHandoffSchema.parse({
    ...handoff,
    signature: (await signBrowserInputHandoff(sessionId, handoff)).toString(
      "hex"
    ),
  });
}

export async function verifyBrowserInputHandoff(
  sessionId: string,
  handoff: BrowserInputHandoff
) {
  if (handoff.expiresAt <= Date.now())
    return { error: "브라우저 입력 요청 시간이 지났어요." } as const;
  const signature = Buffer.from(handoff.signature, "hex");
  const matches = async (candidate: BrowserInputHandoff) =>
    timingSafeEqual(
      signature,
      await signBrowserInputHandoff(sessionId, candidate)
    );
  if (await matches(handoff)) return { handoff } as const;
  // Older workers sometimes omitted an empty field list while relaying a
  // direct handoff. Restore it only when the complete original HMAC matches.
  if (handoff.fields === undefined && handoff.mode !== "details") {
    const original = { ...handoff, fields: [] };
    if (await matches(original)) return { handoff: original } as const;
  }
  return {
    error: "이 대화에서 브라우저 인계 정보를 확인할 수 없어요.",
  } as const;
}

async function signBrowserInputHandoff(
  sessionId: string,
  handoff: Omit<BrowserInputHandoff, "signature">
) {
  const { secretEncryptionKey } = await getInstallationSecrets();
  return createHmac("sha256", Buffer.from(secretEncryptionKey, "base64"))
    .update(
      JSON.stringify([
        "browser-input-v1",
        sessionId,
        handoff.browserSessionId,
        handoff.liveViewUrl,
        handoff.mode,
        handoff.instruction,
        handoff.expiresAt,
        ...(handoff.decision
          ? ["dialog-choice-v1", handoff.decision.id, handoff.decision.labels]
          : []),
        ...(handoff.fields ? ["display-fields", handoff.fields] : []),
        ...(handoff.previewId ? [handoff.previewId] : []),
        ...(handoff.previewFileId
          ? ["kernel-preview", handoff.previewFileId]
          : []),
      ])
    )
    .digest();
}
