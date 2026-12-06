import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import { onDemandInChat } from "@agent/lib/chat-tools";
import {
  beginCredentialDelivery,
  checkCredentialDelivery,
  findVaultApiKey,
} from "@db/services/vault";
import { telegramVaultUrl } from "@shared/vault/telegram";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { applicationOrigin } from "@shared/environment/origin";
import {
  createVaultSetupUrl,
  apiKeyRotationHint,
  credentialDeliveryRefSchema,
  credentialDeliverySetupSchema,
  vaultSetupRequestSchema,
  type VaultSetupRequest,
} from "@shared/vault/schema";

async function enrollmentLink(
  { session }: ToolContext,
  form: VaultSetupRequest | "import"
) {
  const principal = session.auth.current ?? session.auth.initiator;
  if (principal?.principalType !== "user")
    throw new Error("Vault setup requires an authenticated user.");
  const scope = scopeFromPrincipal(principal);
  const { userId } = scope;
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
      existing?.id
    );
    if (url) {
      return {
        url,
        message:
          "Send this exact link in the reply so Telegram can display the vault button. Ask the user to open the button and complete the form privately.",
      };
    }
  } else if (userId.startsWith("better-auth:")) {
    const origin = applicationOrigin();
    return {
      url:
        form === "import"
          ? new URL("/vault?import=chrome", origin).href
          : createVaultSetupUrl(origin, form),
      message:
        "Open this page in the authenticated web workspace to complete the form privately.",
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
    "Create a safe link for adding one supported item to the self-hosted vault. For an API key the user will provide privately, call with kind token and the public service name as label, even when the user did not ask to register a key. In Telegram this checks for an existing key before issuing a link. Other kinds are login (identifierType, exact origin and descriptive label), payment, address, and contact. Never put credentials or private identifiers into tool inputs. Use ordinary non-secret contact details directly when the user supplied them in chat.",
  inputSchema: vaultSetupRequestSchema,
  execute(request, context) {
    return enrollmentLink(context, request);
  },
});

export default defineDynamic((context) =>
  resolveModeValue(context, {
    interactive: {
      vault_credential_delivery: onDemandInChat(
        context,
        vaultCredentialDelivery
      ),
      request_vault_import: onDemandInChat(context, requestVaultImport),
      request_vault_setup:
        context.channel.kind === "channel:telegram"
          ? requestVaultSetup
          : onDemandInChat(context, requestVaultSetup),
    },
    "scheduled-report": { request_vault_setup: requestVaultSetup },
  })
);
