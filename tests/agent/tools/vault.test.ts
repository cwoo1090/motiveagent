import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined));
import { requestVaultImport, requestVaultSetup } from "@agent/tools/vault";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { toolContextFor } from "@tests/helpers/tool-context";

describe("vault enrollment links", () => {
  it.each([
    ["telegram:123", false],
    ["better-auth:web-user", true],
  ] as const)(
    "handles an installation without a Telegram bot for %s",
    async (principalId, eligible) => {
      const { workspaceId } = accessScopeForUser(principalId);
      const context = toolContextFor({
        auth: {
          current: {
            principalType: "user",
            principalId,
            attributes: { workspaceId },
            authenticator: "scheduled-result",
          },
          initiator: null,
        },
      });
      const results = await Promise.all([
        requestVaultImport.execute({}, context),
        requestVaultSetup.execute(
          { kind: "payment", target: "vault" },
          context
        ),
      ]);
      for (const result of results) expect("url" in result).toBe(eligible);
    }
  );
});
