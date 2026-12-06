import { submitExistingCredential } from "@db/services/vault/connections";
import { gateway } from "ai";
import { TRPCError } from "@trpc/server";
import { revokeToken, startAuthorization } from "@vercel/connect";
import { z } from "zod";
import { listBrowserTraces } from "@db/services/browser-traces";
import { saveChat } from "@db/services/chats";
import { cancelChatTask, listChatTasks } from "@db/services/chat-tasks";
import { listChatFindings } from "@db/services/chat-findings";
import { runtimePersonalNoteNamespace } from "@shared/personal-memory/namespace";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";
import { replaceUserProfile } from "@db/services/user-profile";
import { selectGatewayModel } from "@db/services/settings";
import { readWebChatPilot, setWebChatPilot } from "@db/services/webchat-pilot";
import {
  deleteVaultItem,
  saveVaultItem,
  saveVaultItems,
} from "@db/services/vault";
import type { AccessScope } from "@shared/identity/access-scope";
import { openRouterHydrogen } from "@shared/chat/models";
import { saveChatSchema } from "@shared/chat/schema";
import { env } from "@shared/environment";
import {
  googleWorkspaceSubject,
  googleWorkspaceTokenParams,
} from "@shared/google-workspace/connection";
import { userProfileSchema } from "@shared/user-profile/schema";
import {
  credentialSubmissionSchema,
  vaultCreateItemSchema,
  vaultImportItemsSchema,
} from "@shared/vault/schema";
import { createTRPCRouter, protectedProcedure } from "./init";

export const appRouter = createTRPCRouter({
  chats: {
    findings: protectedProcedure
      .input(z.strictObject({ sessionId: z.string().min(1).max(255) }))
      .query(({ ctx, input }) =>
        listChatFindings(
          runtimePersonalNoteNamespace(),
          ctx.scope,
          input.sessionId
        )
      ),
    tasks: protectedProcedure
      .input(z.object({ sessionId: z.string().min(1).max(255) }))
      .query(({ ctx, input }) => listChatTasks(ctx.scope, input.sessionId)),
    cancelTask: protectedProcedure
      .input(z.object({ taskId: z.uuid() }))
      .mutation(async ({ ctx, input }) => {
        const taskId = await cancelChatTask(ctx.scope, input.taskId);
        if (!taskId) return;
        await stopChatTaskWorker(taskId);
      }),
    save: protectedProcedure
      .input(saveChatSchema.omit({ usage: true }))
      .mutation(({ ctx, input }) => saveChat(ctx.scope, input)),
  },
  googleWorkspace: {
    update: protectedProcedure
      .input(z.enum(["connect", "disconnect"]))
      .mutation(async ({ ctx, input }) => {
        if (input === "disconnect") {
          await revokeToken(env.GOOGLE_CONNECTOR_UID, {
            subject: googleWorkspaceSubject(ctx.scope.userId),
          });
          return { redirectTo: "/?google=disconnected" };
        }

        const callbackUrl = new URL("/", ctx.origin);
        callbackUrl.searchParams.set("google", "connected");
        return {
          redirectTo: await startGoogleWorkspaceAuthorization(
            ctx.scope,
            callbackUrl.toString()
          ),
        };
      }),
  },
  settings: {
    webChatPilot: protectedProcedure.query(({ ctx }) =>
      readWebChatPilot(runtimePersonalNoteNamespace(), ctx.scope)
    ),
    setWebChatPilot: protectedProcedure
      .input(z.strictObject({ enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const state = await setWebChatPilot(
          runtimePersonalNoteNamespace(),
          ctx.scope,
          input.enabled
        );
        if (!state.available) throw new TRPCError({ code: "FORBIDDEN" });
        return state;
      }),
    selectModel: protectedProcedure
      .input(z.object({ modelId: z.string().trim().min(1).max(300) }))
      .mutation(({ ctx, input }) =>
        selectGatewayModel(ctx.scope, input.modelId)
      ),
  },
  userProfile: {
    update: protectedProcedure
      .input(userProfileSchema)
      .output(userProfileSchema)
      .mutation(({ ctx, input }) => replaceUserProfile(ctx.scope, input)),
  },
  traces: {
    list: protectedProcedure
      .input(z.object({ cursor: z.string().nullish() }))
      .query(({ ctx, input }) =>
        listBrowserTraces(ctx.scope, input.cursor ?? undefined)
      ),
  },
  vault: {
    connectExisting: protectedProcedure
      .input(credentialSubmissionSchema)
      .mutation(({ ctx, input }) => submitExistingCredential(ctx.scope, input)),
    create: protectedProcedure
      .input(vaultCreateItemSchema)
      .mutation(({ ctx, input }) => saveVaultItem(ctx.scope, input)),
    import: protectedProcedure
      .input(vaultImportItemsSchema)
      .mutation(({ ctx, input }) => saveVaultItems(ctx.scope, input)),
    remove: protectedProcedure
      .input(z.object({ id: z.string().min(1) }))
      .mutation(({ ctx, input }) => deleteVaultItem(ctx.scope, input.id)),
  },
  models: {
    list: protectedProcedure.query(readModelCatalog),
  },
});

export type AppRouter = typeof appRouter;

async function startGoogleWorkspaceAuthorization(
  scope: AccessScope,
  callbackUrl: string
) {
  const authorization = await startAuthorization(
    env.GOOGLE_CONNECTOR_UID,
    googleWorkspaceTokenParams(scope.userId),
    { callbackUrl, expiresInMs: 10 * 60_000 }
  );
  return authorization.url;
}

async function readModelCatalog() {
  const available = gateway.getAvailableModels();
  // Direct OpenRouter models remain selectable when the gateway is unavailable.
  const { models } = env.OPENROUTER_API_KEY
    ? await available.catch(() => ({ models: [] }))
    : await available;
  const catalog = models
    .filter((model) => model.modelType === "language")
    .map((model) => ({
      id: model.id,
      name: model.name,
      ownedBy: model.specification.provider,
      pricing: model.pricing
        ? {
            input: perMillion(model.pricing.input),
            output: perMillion(model.pricing.output),
          }
        : undefined,
    }));
  if (env.OPENROUTER_API_KEY) {
    const { id, name, ownedBy } = openRouterHydrogen;
    catalog.unshift({ id, name, ownedBy, pricing: undefined });
  }

  return z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        ownedBy: z.string(),
        pricing: z
          .object({
            input: z.number().nonnegative().optional(),
            output: z.number().nonnegative().optional(),
          })
          .optional(),
      })
    )
    .parse(catalog);
}

function perMillion(value: string) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed * 1_000_000 : undefined;
}
