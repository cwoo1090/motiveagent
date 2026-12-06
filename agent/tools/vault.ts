import {
  connectionLookupSchema,
  credentialService,
} from "@shared/vault/lookup";
import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import { onDemandInChat } from "@agent/lib/chat-tools";
import {
  beginCredentialDelivery,
  checkCredentialDelivery,
  findVaultApiKey,
} from "@db/services/vault";
import { connectionRequestContext } from "@agent/lib/vault/context";
import { prepareExistingCredential } from "@db/services/vault/connections";
import {
  telegramVaultReplySchema,
  telegramVaultUrl,
} from "@shared/vault/telegram";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { applicationOrigin } from "@shared/environment/origin";
import {
  issuedCredentialSchema,
  credentialDeliverySetupSchema,
  credentialDeliveryRefSchema,
  createVaultSetupUrl,
  apiKeyRotationHint,
  existingCredentialSetupSchema,
  vaultSetupRequestSchema,
  type VaultSetupRequest,
  type CredentialVerification,
} from "@shared/vault/schema";

async function enrollmentLink(
  { session }: ToolContext,
  setup:
    | z.infer<typeof existingCredentialSetupSchema>
    | z.infer<typeof vaultSetupRequestSchema>
    | "import"
) {
  const principal = session.auth.current ?? session.auth.initiator;
  if (principal?.principalType !== "user")
    throw new Error("Vault setup requires an authenticated user.");
  const scope = scopeFromPrincipal(principal);
  const { userId } = scope;
  let previousVerification: CredentialVerification | undefined;
  let form: VaultSetupRequest | "import";
  if (setup !== "import" && setup.kind === "credential") {
    const conversation = userId.startsWith("telegram:")
      ? [
          "telegram",
          principal.attributes.telegramTopicId ?? "0",
          principal.attributes.telegramConversationStart ?? "0",
        ].join("/")
      : session.id;
    const connection = await prepareExistingCredential(
      scope,
      setup,
      conversation
    );
    if (!connection.form) return connection;
    previousVerification = connection.verification;
    form = connection.form;
  } else {
    form = setup;
  }
  if (userId.startsWith("telegram:")) {
    const existing =
      form !== "import" && form.kind === "token" && form.label
        ? await findVaultApiKey(scope, form.label)
        : undefined;
    if (existing && existing.hint !== apiKeyRotationHint)
      return {
        status: "already_saved",
        message:
          "A key for this service is already saved in this workspace. Do not request it again.",
      };
    const url = telegramVaultUrl(
      userId.slice("telegram:".length),
      form,
      existing?.id,
      form !== "import" &&
        form.kind === "credential" &&
        principal.attributes.telegramMessageId
        ? telegramVaultReplySchema.safeParse({
            messageId: principal.attributes.telegramMessageId,
            topicId: principal.attributes.telegramTopicId,
            conversationStart: principal.attributes.telegramConversationStart,
          }).data
        : undefined
    );
    if (url) {
      return {
        url,
        ...(previousVerification && { verification: previousVerification }),
        ...(form !== "import" &&
          form.kind === "credential" && {
            usesSavedKey: Boolean(form.savedId ?? form.chatCredentialId),
          }),
        message:
          "Send this exact link in the reply so Telegram can display the vault button. Ask the user to open the button and complete the form privately.",
      };
    }
  } else if (userId.startsWith("better-auth:")) {
    const origin = applicationOrigin();
    const url =
      form === "import"
        ? new URL("/vault?import=chrome", origin).href
        : createVaultSetupUrl(origin, form);
    return {
      ...(previousVerification && { verification: previousVerification }),
      ...(form !== "import" &&
        form.kind === "credential" && {
          usesSavedKey: Boolean(form.savedId ?? form.chatCredentialId),
        }),
      url,
      message: `Include the clickable owner link in the reply you send now. Copy this Markdown link exactly: [Vault 열기](${url})`,
    };
  }
  return {
    status: "vault_setup_unavailable",
    message:
      "Vault enrollment is unavailable for this workspace. Telegram requires a configured bot and the application's public HTTPS origin. Do not request credentials or password exports in chat.",
  };
}

export const requestVaultImport = defineTool({
  description:
    "Create a direct self-hosted link for bulk-importing login credentials from a Chrome or Google Password Manager CSV into the encrypted vault. Use this when the user wants to import or migrate multiple browser passwords. Never ask them to send the CSV or any password in chat.",
  inputSchema: z.object({}),
  execute(_input, context) {
    return enrollmentLink(context, "import");
  },
});

export const vaultCredentialDelivery = defineTool({
  description:
    "Authorize the browser worker to save an API key or Client ID and Client Secret from its issuer's Copy buttons in the authenticated user's Vault. Begin with the public service name and credential kind, set saveBy to browser_worker, and pass the resulting requestId as run_browser.credential_delivery_request_id. Check with the original requestId. Only a stored receipt confirms the save.",
  inputSchema: z.discriminatedUnion("action", [
    credentialDeliverySetupSchema.extend({ action: z.literal("begin") }),
    credentialDeliveryRefSchema.extend({ action: z.literal("check") }),
  ]),
  async execute(input, { session }) {
    const principal = session.auth.current ?? session.auth.initiator;
    if (session.parent || principal?.principalType !== "user")
      throw new Error(
        "Private credential delivery requires an authenticated coordinator."
      );
    const scope = scopeFromPrincipal(principal);
    if (input.action === "check")
      return checkCredentialDelivery(scope, input.requestId);
    return beginCredentialDelivery(scope, {
      service: input.service,
      credentialKind: input.credentialKind,
      saveBy: input.saveBy,
    });
  },
});

export const requestVaultSetup = defineTool({
  description:
    "Create a safe link for adding one supported item to the self-hosted vault. For a service connection or a read using a personal key, use kind credential, target vault, the public service label and credentialKind. Infer the service and lookup from the active user task or issuer screen. Pass the chatCredentialId from private input when supplied, never the values. Set lookup to the requested supported read, omit for the default first result, or use unavailable if no operation can answer the request. Supported reads: Toss Securities and Alpaca Paper/Live: holdings (optional symbol, sort and row limit), accounts; GitHub: repositories, profile. Resolve Alpaca paper vs live from the user or ask when ambiguous. Report verification.read from a completed read, or deliver the private link. For a personal API key needed for the user's task, call with kind token and the public service name as label, even when the user did not ask to register a key. In Telegram this checks for an existing key before issuing a link. Other kinds are login (identifierType, exact origin and descriptive label), payment, address, and contact. Never put credentials or private identifiers into tool inputs. Use ordinary non-secret contact details directly when the user supplied them in chat.",
  inputSchema: z.union([
    existingCredentialSetupSchema,
    vaultSetupRequestSchema,
  ]),
  execute(request, context) {
    if (
      request.kind === "credential" &&
      !resolveModeValue(context, { interactive: true })
    )
      return {
        status: "interactive_connection_required",
        message: "The owner can connect the credential in their conversation.",
      };
    return enrollmentLink(context, request);
  },
});

const readConnectedService = defineTool({
  description:
    "Read the user's requested data with the personal credential for a service identified in this conversation. Use the public service name inferred from this conversation. Select the operation the user requested; omit lookup for one useful default. Pass chatCredentialId when the user's input was received privately. This tool handles private enrollment if needed. Never pass key values.",
  inputSchema: z.strictObject({
    service: issuedCredentialSchema.shape.service,
    lookup: connectionLookupSchema.optional(),
    chatCredentialId: z.uuid().optional(),
  }),
  async execute(input, ctx) {
    const service = credentialService(input.service);
    if (!service)
      return {
        status: "unsupported",
        message:
          "No registered read for that service. For Alpaca determine Paper or Live. Tell the user what is missing; do not try keys against candidate endpoints.",
      };
    return enrollmentLink(ctx, {
      kind: "credential",
      target: "vault",
      label: service.name,
      credentialKind: service.credentialKind,
      lookup: input.lookup,
      chatCredentialId: input.chatCredentialId,
    });
  },
});

export default defineDynamic((context) =>
  resolveModeValue(context, {
    interactive: {
      read_connected_service: connectionRequestContext(context)
        ? readConnectedService
        : onDemandInChat(context, readConnectedService),
      vault_credential_delivery: onDemandInChat(
        context,
        vaultCredentialDelivery
      ),
      request_vault_import: onDemandInChat(context, requestVaultImport),
      request_vault_setup:
        context.channel.kind === "channel:telegram" ||
        connectionRequestContext(context)
          ? requestVaultSetup
          : onDemandInChat(context, requestVaultSetup),
    },
    "scheduled-report": { request_vault_setup: requestVaultSetup },
  })
);
