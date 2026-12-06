import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";
import {
  listWorkerAnalyses,
  persistWorkerAnalysis,
  readWorkerAnalysis,
} from "@db/services/analysis-snapshots";
import { webChatMarketPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";

function workerIdentity(
  context: Pick<ToolContext | DynamicContext, "session" | "channel">
) {
  const principal = webChatMarketPrincipal(context);
  if (
    context.channel.kind !== "channel:chat-task" ||
    principal?.authenticator !== "chat-task-worker"
  )
    throw new Error("An authenticated WebChat research worker is required.");
  const { chatTaskId, chatTaskRevision } = principal.attributes;
  return {
    ...scopeFromPrincipal(principal),
    taskId: z.uuid().parse(chatTaskId),
    revision: z.coerce.number().int().nonnegative().parse(chatTaskRevision),
    workerSessionId: context.session.id,
  };
}

export function saveAnalysisSnapshot(
  context: ToolContext,
  input: Parameters<typeof persistWorkerAnalysis>[2]
) {
  return persistWorkerAnalysis(workerIdentity(context), context.callId, input);
}

export function readAnalysisSnapshot(
  context: Parameters<typeof workerIdentity>[0],
  id: string
) {
  return readWorkerAnalysis(workerIdentity(context), id);
}

export function listAnalysisSnapshots(
  context: Parameters<typeof workerIdentity>[0],
  options: Parameters<typeof listWorkerAnalyses>[1]
) {
  return listWorkerAnalyses(workerIdentity(context), options);
}
