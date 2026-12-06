import { setTimeout } from "node:timers/promises";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import {
  checkCredentialDelivery,
  storeBrowserCredentialDelivery,
  validateWorkerCredentialRequest,
} from "@db/services/vault";
import {
  apiKeyValueSchema,
  credentialDeliveryRefSchema,
} from "@shared/vault/schema";
import { publicBrowserUrl, requireWorkerScope } from "../lib/access";
import { credentialDeliveryBrowserTags } from "../lib/credential-delivery";
import { kernel } from "../lib/kernel";
import { requireOwnedBrowserSession } from "../lib/owned-browser";
import { withBrowserLoopSessionLock } from "../lib/semantic-loop";

const copySelector = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .describe("CSS selector for the visible Copy button for this field.");

export default defineTool({
  description:
    "Click the issuer's visible Copy button(s) and privately save the resulting API key or Client ID and Client Secret in the user's encrypted Vault. Only use this for the authorized connection and original request ID, in the browser created with that request. Pass the issuer's exact HTTPS origin and CSS selectors for its Copy buttons. Never pass credential values. Only stored confirms the save.",
  inputSchema: credentialDeliveryRefSchema.extend({
    session_id: z.string().min(1),
    origin: publicBrowserUrl.refine((value) => new URL(value).origin === value),
    buttons: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("api_key"), value: copySelector }),
      z.strictObject({
        kind: z.literal("client_credentials"),
        client_id: copySelector,
        client_secret: copySelector,
      }),
    ]),
  }),
  async execute({ requestId, session_id, origin, buttons }, context) {
    const principal =
      context.session.auth.current ?? context.session.auth.initiator;
    if (
      principal?.principalType !== "user" ||
      !resolveModeValue(context, { interactive: true })
    )
      throw new Error(
        "Saving a credential requires an interactive user session."
      );

    const scope = await requireWorkerScope(context);
    await requireOwnedBrowserSession(scope, session_id, context.session.id);
    const signal = context.abortSignal;
    return withBrowserLoopSessionLock(session_id, async () => {
      const browser = await kernel.browsers
        .retrieve(session_id, {}, { signal })
        .catch(() => {
          throw new Error("The private credential browser is unavailable.");
        });
      if (
        browser.tags?.private_credential_delivery !== "true" ||
        browser.tags.credential_delivery_binding !==
          credentialDeliveryBrowserTags(requestId).credential_delivery_binding
      )
        throw new Error("This browser is not bound to the credential request.");

      const previous = await checkCredentialDelivery(scope, requestId);
      if (previous.status !== "not_stored") return previous;
      const kind = await validateWorkerCredentialRequest(scope, requestId);
      if (kind !== buttons.kind)
        throw new Error(
          "The Copy buttons must match the requested credential kind."
        );
      if (
        buttons.kind === "client_credentials" &&
        buttons.client_id === buttons.client_secret
      )
        throw new Error(
          "Use a separate Copy button for each credential field."
        );

      const copy = (selector: string) =>
        readCopiedValue(session_id, origin, selector, signal);
      const credential =
        buttons.kind === "api_key"
          ? { kind: buttons.kind, value: await copy(buttons.value) }
          : {
              kind: buttons.kind,
              client_id: await copy(buttons.client_id),
              client_secret: await copy(buttons.client_secret),
            };
      if (
        credential.kind === "client_credentials" &&
        credential.client_id === credential.client_secret
      )
        throw new Error(
          "Both Copy buttons returned the same credential field."
        );
      return storeBrowserCredentialDelivery(scope, requestId, credential);
    });
  },
});

async function readCopiedValue(
  sessionId: string,
  origin: string,
  selector: string,
  signal: AbortSignal
) {
  const computer = kernel.browsers.computer;
  try {
    await computer.writeClipboard(sessionId, { text: "" }, { signal });
    const clicked = await kernel.browsers.playwright.execute(
      sessionId,
      {
        code: `
const expectedOrigin = ${JSON.stringify(origin)};
const matches = [];
for (const tab of page.context().pages()) {
  if (new URL(tab.url()).origin !== expectedOrigin) continue;
  const button = tab.locator(${JSON.stringify(`css=${selector}`)})
    .and(tab.locator('button, [role="button"], input[type="button"]'));
  if (await button.count() === 1 && await button.isVisible()) matches.push({ tab, button });
}
if (matches.length !== 1) return false;
const { tab, button } = matches[0];
await tab.bringToFront();
if (new URL(tab.url()).origin !== expectedOrigin) return false;
await button.click({ timeout: 2_000 });
return new URL(tab.url()).origin === expectedOrigin;`,
        timeout_sec: 5,
      },
      { signal }
    );
    if (clicked.success && clicked.result === true) {
      // Some issuers write to the clipboard asynchronously after the click.
      /* oxlint-disable eslint/no-await-in-loop -- Poll this clipboard in order while holding the browser lock. */
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const { text } = await computer.readClipboard(sessionId, { signal });
        if (text) return apiKeyValueSchema.parse(text.trim());
        await setTimeout(150, undefined, { signal });
      }
      /* oxlint-enable eslint/no-await-in-loop */
    }
  } catch {
    signal.throwIfAborted();
    // Provider and validation errors can contain browser data.
  } finally {
    await computer
      .writeClipboard(
        sessionId,
        { text: "" },
        {
          signal: AbortSignal.timeout(5_000),
          maxRetries: 0,
        }
      )
      .catch(() => {
        throw new Error("The private browser clipboard could not be cleared.");
      });
  }
  throw new Error(
    "No credential was copied from the issuer's visible Copy button."
  );
}
