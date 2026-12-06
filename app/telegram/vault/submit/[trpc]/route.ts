import { isDeepStrictEqual } from "node:util";
import { initTRPC, TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { sendVaultReceipt } from "../../receipt";
import { submitExistingCredential } from "@db/services/vault/connections";
import { replaceExposedApiKey, saveVaultItems } from "@db/services/vault";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import { applicationOrigin } from "@shared/environment/origin";
import {
  credentialSubmissionSchema,
  verificationMessage,
  parseLoginVaultPayload,
  vaultCreateItemSchema,
  vaultImportItemsSchema,
} from "@shared/vault/schema";
import { authorizeVaultSubmission } from "../../authorization";

const t = initTRPC
  .context<NonNullable<ReturnType<typeof authorizeVaultSubmission>>>()
  .create({
    errorFormatter(options) {
      const response = options.shape;
      // Keep database diagnostics, submitted fields and stack traces out of this public transport.
      return {
        ...response,
        message:
          options.error.code === "BAD_REQUEST"
            ? "Check the vault form details."
            : "Vault submission failed.",
        data: { ...response.data, stack: undefined },
      };
    },
  });
const enrollment = t.router({
  vault: {
    connectExisting: t.procedure
      .input(credentialSubmissionSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          ctx.form === "import" ||
          ctx.form.kind !== "credential" ||
          !isDeepStrictEqual(ctx.form, input.form)
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        // Only the owner-bound signed form selects the service, credential and request.
        const receipt = await submitExistingCredential(ctx.scope, {
          form: ctx.form,
          credential: input.credential,
          ...(input.swap !== undefined && { swap: input.swap }),
        });
        if (ctx.reply) {
          await sendVaultReceipt(
            ctx.scope,
            ctx.id,
            ctx.reply,
            ctx.form.label +
              " 키가 금고에 저장되어 있어요. " +
              verificationMessage(receipt)
          ).catch(() => {
            console.warn(
              "Telegram vault verification receipt was not delivered."
            );
          });
        }
        return receipt;
      }),
    create: t.procedure
      .input(vaultCreateItemSchema)
      .mutation(async ({ ctx, input }) => {
        const { form } = ctx;
        if (form === "import" || form.kind !== input.kind)
          throw new TRPCError({ code: "FORBIDDEN" });
        if (form.kind === "token") {
          if (form.label && form.label !== input.label)
            throw new TRPCError({ code: "FORBIDDEN" });
          if (ctx.replaceTokenId) {
            await replaceExposedApiKey(
              ctx.scope,
              ctx.replaceTokenId,
              input,
              ctx.id
            );
            return;
          }
        }
        if (form.kind === "login") {
          const login = parseLoginVaultPayload(input.secret);
          if (
            !login ||
            !("origin" in login) ||
            login.origin !== form.origin ||
            login.identifier.type !== form.identifierType
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Use the requested login type and website.",
            });
        }
        await saveVaultItems(ctx.scope, [input], ctx.id);
      }),
    import: t.procedure
      .input(vaultImportItemsSchema)
      .mutation(async ({ ctx, input }) => {
        if (ctx.form !== "import") throw new TRPCError({ code: "FORBIDDEN" });
        await saveVaultItems(ctx.scope, input, ctx.id);
      }),
  },
});

export async function POST(request: Request) {
  if (request.headers.get("origin") !== applicationOrigin())
    return new Response(null, { status: 403 });
  const auth = authorizeVaultSubmission(
    request.headers.get("x-motive-vault-request") ?? "",
    request.headers.get("x-telegram-init-data") ?? ""
  );
  if (!auth) return new Response(null, { status: 403 });
  const path = new URL(request.url).pathname;
  const operation =
    auth.form === "import"
      ? "import"
      : auth.form.kind === "credential"
        ? "connectExisting"
        : "create";
  if (
    path !== "/telegram/vault/submit/vault." + operation ||
    !(await isInvitedTelegramUser(auth.scope.userId.slice("telegram:".length)))
  )
    return new Response(null, { status: 403 });
  return fetchRequestHandler({
    endpoint: "/telegram/vault/submit",
    allowBatching: false,
    req: request,
    router: enrollment,
    createContext: () => auth,
    responseMeta: () => ({ headers: { "cache-control": "no-store" } }),
  });
}
