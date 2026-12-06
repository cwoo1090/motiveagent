import type { SessionContext } from "eve/context";
import { z } from "zod";
import { isSessionOwned } from "@db/services/sessions";
import { resolveModeValue } from "@agent/lib/mode";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";

export const publicBrowserUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}, "Research browsers require an HTTPS page without embedded credentials.");

export function isPublicResearchWorker(context: {
  readonly session: Pick<SessionContext["session"], "auth">;
}) {
  return resolveModeValue(context, { "chat-task-worker": true }) === true;
}

export async function requireWorkerScope(
  context: Pick<SessionContext, "session">,
  { allowPublicResearch = false } = {}
) {
  const parent = context.session.parent;
  if (!parent) throw new Error("Browser tools require a delegated worker.");

  const caller = context.session.auth.current ?? context.session.auth.initiator;
  if (!caller) throw new Error("An authenticated user is required.");
  if (!allowPublicResearch && isPublicResearchWorker(context)) {
    throw new Error("This tool is outside the public research browser scope.");
  }
  const scope = scopeFromPrincipal(caller);
  const [ownsWorker, ownsParent] = await Promise.all([
    isSessionOwned(scope, context.session.id),
    isSessionOwned(scope, parent.rootSessionId),
  ]);
  if (!ownsWorker || !ownsParent) {
    throw new Error("The authenticated user does not own this worker session.");
  }
  return scope;
}
