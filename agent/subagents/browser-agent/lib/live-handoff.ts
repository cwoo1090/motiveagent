import { sessions } from "eve/server";
import type { BrowserRetrieveResponse } from "@onkernel/sdk/resources/browsers";
import type { WorkflowStepToolContext } from "eve/tools";
import { z } from "zod";
import { listHandoffBrowsers } from "@db/services/browsers";
import { resolveModeValue } from "@agent/lib/mode";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { kernel } from "./kernel";
import { issueBrowserInputHandoff, verifyBrowserInputHandoff } from "./handoff";
import { applyBrowserDecision } from "./dialog/decision";
import { requireOwnedBrowserSession } from "./owned-browser";
import { browserDecisionQuestion } from "@agent/lib/browser-decision";
import type { browserInputHandoffSchema } from "./completion";
import { captureHandoffPreview } from "./image/preview";
import {
  taskCompletionSchema,
  type browserInputRequestSchema,
} from "./completion";

export async function liveBrowserHandoff(
  root: string,
  browser: Pick<
    BrowserRetrieveResponse,
    "session_id" | "browser_live_view_url" | "deleted_at" | "tags"
  >,
  request: z.infer<typeof browserInputRequestSchema>,
  telegram: boolean,
  signal: AbortSignal
) {
  const liveViewUrl = browser.browser_live_view_url;
  if (!liveViewUrl || browser.deleted_at)
    throw new Error(
      "No active Live View is available for this browser session."
    );
  const previewFileId =
    telegram && browser.tags?.private_credential_delivery !== "true"
      ? await captureHandoffPreview(browser.session_id, signal).catch(
          () => undefined
        )
      : undefined;
  signal.throwIfAborted();
  return taskCompletionSchema.parse({
    status: "awaiting_browser_input",
    message: request.instruction,
    images: [],
    browserInput: await issueBrowserInputHandoff(root, {
      ...request,
      browserSessionId: browser.session_id,
      liveViewUrl,
      previewFileId,
    }),
  });
}

export async function handoffActiveBrowser(
  ctx: WorkflowStepToolContext,
  parentCallId: string | undefined,
  blocker?: string
) {
  const actor = ctx.session.auth.current ?? ctx.session.auth.initiator;
  if (!actor || !resolveModeValue(ctx, { interactive: true })) return undefined;
  const scope = scopeFromPrincipal(actor);
  const root = ctx.session.id;
  const workerIds = new Set<string>();
  let taskId: string | undefined;
  const signal = AbortSignal.any([
    ctx.abortSignal,
    AbortSignal.timeout(15_000),
  ]);
  for await (const event of sessions
    .attach(root)
    .stream({ startIndex: 0, follow: false, signal })) {
    if (event.type === "call.started" && event.data.callId === parentCallId)
      taskId = event.data.taskId;
    if (event.type !== "child.opened" || event.data.name !== "browser-agent")
      continue;
    const { owner, sessionId } = event.data;
    if (
      !parentCallId ||
      ("callId" in owner
        ? owner.callId === parentCallId
        : owner.taskId === taskId)
    ) {
      workerIds.add(sessionId);
      if (parentCallId) break;
    }
  }
  if (!workerIds.size) return undefined;
  const records = await listHandoffBrowsers(scope, [...workerIds]);
  const browsers = await Promise.all(
    records.map(async ({ sessionId }) => {
      try {
        return await kernel.browsers.retrieve(sessionId, {}, { signal });
      } catch (error) {
        if (
          z
            .object({ status: z.union([z.literal(404), z.literal(410)]) })
            .safeParse(error).success
        )
          return undefined;
        throw error;
      }
    })
  );
  const active = browsers.filter(
    (browser) => browser && !browser.deleted_at && browser.browser_live_view_url
  );
  if (active.length > 1)
    return taskCompletionSchema.parse({
      status: "failure",
      images: [],
      message:
        "이 대화에 열려 있는 브라우저가 여러 개예요. 어떤 작업의 화면을 열어 드릴까요?",
    });
  const browser = active[0];
  if (!browser) return undefined;
  return liveBrowserHandoff(
    root,
    browser,
    {
      mode: "takeover",
      fields: [],
      instruction: blocker
        ? `${blocker}\n\n‘브라우저 열기’를 눌러 현재 화면을 확인해 주세요. 직접 조작을 마치시면 ‘조작 완료’를 눌러 주세요.`
        : "‘브라우저 열기’를 누르면 지금 작업하던 화면을 직접 보거나 조작하실 수 있어요. 다 보셨으면 ‘조작 완료’를 눌러 주세요.",
    },
    ctx.channel.kind === "channel:telegram",
    ctx.abortSignal
  );
}

export async function applyChatDecision(
  ctx: WorkflowStepToolContext,
  handoff: z.infer<typeof browserInputHandoffSchema>,
  label: string
) {
  const actor = ctx.session.auth.current ?? ctx.session.auth.initiator;
  if (
    !actor ||
    handoff.mode !== "decision" ||
    !handoff.decision ||
    !(await verifyBrowserInputHandoff(ctx.session.id, handoff)).handoff
  )
    return "changed";
  const { decision } = handoff;
  try {
    const active = await browserDecisionQuestion(
      sessions.attach(ctx.session.id),
      decision.id,
      AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(8000)])
    );
    if (!active?.unique) return "ambiguous";
    await requireOwnedBrowserSession(
      scopeFromPrincipal(actor),
      handoff.browserSessionId
    );
    if (handoff.expiresAt <= Date.now()) return "changed";
    return (await applyBrowserDecision(
      handoff.browserSessionId,
      decision,
      label,
      ctx.abortSignal
    ))
      ? "dispatched"
      : "changed";
  } catch {
    ctx.abortSignal.throwIfAborted();
    // A lost response may follow a successful click. Never reissue it.
    return "unknown";
  }
}
