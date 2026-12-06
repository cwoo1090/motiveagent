import { db } from "@db";
import { ensureScope } from "@db/services/scope";
import { selectGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import { env, localAgentEvalEnabled } from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";

const port = process.argv[2];
if (
  !localAgentEvalEnabled ||
  !port ||
  !/^\d+$/u.test(port) ||
  env.DATABASE_URL !==
    `postgresql://postgres:postgres@127.0.0.1:${port}/open_instinct`
) {
  throw new Error(
    "The eval model seed requires the supervisor's local database."
  );
}

try {
  const scope = accessScopeForUser("better-auth:browser-benchmark");
  await ensureScope(scope);
  await selectGatewayModel(scope, openRouterHydrogen.id);
  console.info(`Agent eval workspace model: ${openRouterHydrogen.id}`);
} finally {
  await db.$client.end();
}
