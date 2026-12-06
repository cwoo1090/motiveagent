import { isMotiveChatChannel } from "@shared/chat/channel";
import {
  defineMemoryProvider,
  type MemoryOperationContext,
  type MemoryProvider,
  type MemoryRecallHandler,
  type MemoryScopeContext,
} from "eve/memory";
import { z } from "zod";
import type { env } from "@shared/environment";
import { resolveModeValue } from "@agent/lib/mode";

export function resolveProfileMemoryBackend(
  environment: Pick<
    typeof env,
    "BLOB_READ_WRITE_TOKEN" | "BLOB_STORE_ID" | "NODE_ENV" | "VERCEL_ENV"
  >
) {
  if (environment.NODE_ENV !== "production") {
    return { kind: "automatic" as const };
  }

  if (environment.BLOB_STORE_ID) {
    return {
      kind: "vercel-blob" as const,
      options: { storeId: environment.BLOB_STORE_ID },
    };
  }

  return environment.VERCEL_ENV === undefined &&
    environment.BLOB_READ_WRITE_TOKEN
    ? {
        kind: "vercel-blob" as const,
        options: { token: environment.BLOB_READ_WRITE_TOKEN },
      }
    : { kind: "automatic" as const };
}

export function resolveProfileMemoryScope(context: MemoryScopeContext) {
  const caller = context.session.auth.current;
  // Motive's interactive chat profile is projected from private notes with evidence.
  // Its main session and delegated workers never mount the old document.
  if (
    isMotiveChatChannel(context.channel.kind) ||
    context.channel.kind === "channel:chat-task" ||
    caller?.attributes.conversationChannel === "eve" ||
    caller?.attributes.conversationChannel === "telegram"
  )
    return null;
  const workspaceId = z.string().safeParse(caller?.attributes.workspaceId);
  const scope =
    caller?.principalType === "user" && workspaceId.success
      ? workspaceId.data
      : null;
  return resolveModeValue(context, {
    interactive: scope,
    "scheduled-worker":
      caller?.attributes.conversationChannel === "linq" ? scope : null,
  });
}

export function configureProfileMemoryProvider(provider: MemoryProvider) {
  // eve recalls memory before each turn, outside the history compaction rewrites.
  return defineMemoryProvider({
    ...provider,
    recall: {
      "turn.started": (context) =>
        recallWithCancellationReason(provider.recall["turn.started"], context),
    },
    async tools(context) {
      if (
        !resolveProfileMemoryScope(context) ||
        !resolveModeValue(context, { interactive: true })
      )
        return null;
      return provider.tools?.(context) ?? null;
    },
  });
}

async function recallWithCancellationReason<
  Context extends MemoryOperationContext,
>(handler: MemoryRecallHandler<Context>, context: Context) {
  try {
    return await handler(context);
  } catch (error) {
    if (context.abortSignal.aborted) {
      context.abortSignal.throwIfAborted();
    }
    throw error;
  }
}
