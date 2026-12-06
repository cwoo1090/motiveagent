import type { auth as googleAuth } from "@googleapis/gmail";
import { connect, type EveAuthorizationOptions } from "@vercel/connect/eve";
import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { env } from "@shared/environment";
import { getInstallationSecrets } from "@db/services/installation-secrets";
import { signTelegramGoogleCallback } from "@shared/google-workspace/telegram-callback";
import {
  googleWorkspaceSubject,
  googleWorkspaceScopes,
} from "@shared/google-workspace/connection";

export const googleWorkspaceAuthOptions = {
  connector: env.GOOGLE_CONNECTOR_UID,
  createSubject(principal) {
    if (principal.type !== "user") {
      throw new Error(
        "Google Workspace requires an authenticated OpenInstinct user."
      );
    }
    return googleWorkspaceSubject(principal.id);
  },
  tokenParams: { scopes: [...googleWorkspaceScopes] },
  validate: true,
} satisfies EveAuthorizationOptions;

const googleAuthorization = connect(googleWorkspaceAuthOptions);
const googleWorkspaceAuth: typeof googleAuthorization = {
  ...googleAuthorization,
  async startAuthorization(input) {
    if (
      input.principal.type !== "user" ||
      !input.principal.id.startsWith("telegram:")
    ) {
      return googleAuthorization.startAuthorization(input);
    }
    const { betterAuthSecret } = await getInstallationSecrets();
    return googleAuthorization.startAuthorization({
      ...input,
      callbackUrl: signTelegramGoogleCallback(
        input.callbackUrl,
        input.principal.id,
        betterAuthSecret
      ),
    });
  },
};

export async function withGoogleAuth<T>(
  ctx: ToolContext,
  execute: (authClient: InstanceType<typeof googleAuth.OAuth2>) => Promise<T>
) {
  const [{ token }, { auth }] = await Promise.all([
    ctx.getToken(googleWorkspaceAuth),
    import("@googleapis/gmail"),
  ]);
  const authClient = new auth.OAuth2();
  authClient.setCredentials({ access_token: token });

  try {
    return await execute(authClient);
  } catch (error) {
    if (googleApiErrorStatus(error) === 401) {
      ctx.requireAuth(googleWorkspaceAuth);
    }
    throw error;
  }
}

const googleApiErrorSchema = z.object({
  response: z.object({ status: z.number() }),
});

export function googleApiErrorStatus(cause: unknown) {
  const result = googleApiErrorSchema.safeParse(cause);
  return result.success ? result.data.response.status : undefined;
}
