import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, expect, it, vi } from "vitest";
import { credentialDeliveryBrowserTags } from "@agent/subagents/browser-agent/lib/credential-delivery";
import { kernel } from "@agent/subagents/browser-agent/lib/kernel";
import copyCredentialToVault from "@agent/subagents/browser-agent/tools/copy_credential_to_vault";
import { vaultCredentialDelivery } from "@agent/tools/vault";
import * as database from "@db";
import * as schema from "@db/schema";
import { createBrowserSession } from "@db/services/browsers";
import * as installation from "@db/services/installation-secrets";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import { deleteVaultItem, readVaultSecret } from "@db/services/vault";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { toolContextFor } from "@tests/helpers/tool-context";

afterEach(() => vi.restoreAllMocks());

it.each([
  {
    kind: "api_key",
    value: "synthetic-key",
    buttons: { kind: "api_key", value: "#key-copy" },
  },
  {
    kind: "client_credentials",
    client_id: "synthetic-client-id",
    client_secret: "synthetic-client-secret",
    buttons: {
      kind: "client_credentials",
      client_id: "#id-copy",
      client_secret: "#secret-copy",
    },
  },
] as const)(
  "copies and encrypts $kind through the assigned worker",
  async ({ buttons, ...credential }) => {
    const pg = new PGlite();
    try {
      const db = drizzle(pg, { schema });
      await migrate(db, { migrationsFolder: "db/migrations" });
      // SAFETY: PGlite uses the same migrated PostgreSQL schema as the production driver.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Same Drizzle schema with a test transport.
      vi.spyOn(database, "db", "get").mockReturnValue(db as never);
      vi.spyOn(installation, "getInstallationSecrets").mockResolvedValue({
        version: 1,
        betterAuthSecret: "test",
        secretEncryptionKey: randomBytes(32).toString("base64"),
      });
      const scope = accessScopeForUser("better-auth:copy-integration");
      const root = toolContextFor({
        auth: {
          current: {
            principalId: scope.userId,
            principalType: "user",
            authenticator: "better-auth",
            attributes: { workspaceId: scope.workspaceId },
          },
          initiator: null,
        },
      });
      const worker = toolContextFor({
        auth: root.session.auth,
        parentSessionId: root.session.id,
        sessionId: "issuer-browser-worker",
      });
      const begin = {
        action: "begin",
        service: "Example Issuer",
        credentialKind: credential.kind,
        saveBy: "browser_worker",
      } as const;
      const request = await vaultCredentialDelivery.execute(begin, root);
      if (!("requestId" in request))
        throw new Error("Expected a delivery request.");
      const input = {
        requestId: request.requestId,
        session_id: "issuer-browser",
        origin: "https://issuer.test",
        buttons,
      };
      await ensureScope(scope);
      await claimSession(scope, root.session.id);
      await expect(
        copyCredentialToVault.execute(input, worker)
      ).rejects.toThrow("does not own this worker session");
      await claimSession(scope, worker.session.id);
      await createBrowserSession(scope, {
        createdAt: new Date().toISOString(),
        sessionId: input.session_id,
        workerSessionId: worker.session.id,
      });
      const browser = {
        session_id: input.session_id,
        cdp_ws_url: "wss://kernel.test/cdp",
        created_at: new Date().toISOString(),
        headless: false,
        memory: "2GiB",
        region: "us-east",
        stealth: true,
        timeout_seconds: 900,
        webdriver_ws_url: "wss://kernel.test/webdriver",
      } as const;
      const retrieve = vi
        .spyOn(kernel.browsers, "retrieve")
        .mockResolvedValue(browser);
      const click = vi.spyOn(kernel.browsers.playwright, "execute");
      const clear = vi
        .spyOn(kernel.browsers.computer, "writeClipboard")
        .mockResolvedValue(undefined);
      const read = vi.spyOn(kernel.browsers.computer, "readClipboard");
      const values =
        credential.kind === "api_key"
          ? [credential.value]
          : [credential.client_id, credential.client_secret];
      await expect(
        copyCredentialToVault.execute(input, worker)
      ).rejects.toThrow("not bound to the credential request");
      expect(clear).not.toHaveBeenCalled();
      retrieve.mockResolvedValue({
        ...browser,
        tags: credentialDeliveryBrowserTags(request.requestId),
      });

      click.mockResolvedValueOnce({ success: false, error: values.join(" ") });
      await expect(
        copyCredentialToVault.execute(input, worker)
      ).rejects.toThrow(
        "No credential was copied from the issuer's visible Copy button."
      );
      expect(read).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalledTimes(2);

      for (const value of values) read.mockResolvedValueOnce({ text: value });
      click.mockResolvedValue({ success: true, result: true });
      const stored = await copyCredentialToVault.execute(input, worker);
      if (!("status" in stored) || stored.status !== "stored")
        throw new Error("Expected a committed Vault receipt.");
      expect(await readVaultSecret(scope, stored.handle)).toBe(
        JSON.stringify({ version: 1, ...credential })
      );
      expect(await copyCredentialToVault.execute(input, worker)).toEqual(
        stored
      );
      expect(read).toHaveBeenCalledTimes(values.length);
      expect(clear).toHaveBeenCalledTimes(2 + values.length * 2);
      const safeTrace = JSON.stringify([
        stored,
        click.mock.calls,
        clear.mock.calls,
        await db.select().from(schema.encryptedSecrets),
      ]);
      expect(values.some((value) => safeTrace.includes(value))).toBe(false);
      await deleteVaultItem(scope, stored.handle);
      expect(await copyCredentialToVault.execute(input, worker)).toEqual({
        status: "removed",
        service: begin.service,
      });
      expect(read).toHaveBeenCalledTimes(values.length);
    } finally {
      await pg.close();
    }
  },
  20_000
);
