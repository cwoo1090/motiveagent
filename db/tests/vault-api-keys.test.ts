import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import * as installation from "@db/services/installation-secrets";
import { ensureScope } from "@db/services/scope";
import {
  deleteVaultItem,
  findVaultApiKey,
  readVaultSecret,
  replaceExposedApiKey,
  saveExposedApiKey,
  saveVaultItems,
} from "@db/services/vault";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { apiKeyRotationHint } from "@shared/vault/schema";

const client = new PGlite();
const database = drizzle(client, { schema });
const scope = accessScopeForUser("telegram:17");
const other = accessScopeForUser("telegram:18");
const key = {
  kind: "token",
  secret: "new-test-value",
  account: "",
  label: "Example",
} as const;

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The migrated PGlite test database implements the same Drizzle operations and schema.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Same Drizzle schema with a PGlite transport.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  vi.spyOn(installation, "getInstallationSecrets").mockResolvedValue({
    version: 1,
    betterAuthSecret: "test",
    secretEncryptionKey: randomBytes(32).toString("base64"),
  });
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("encrypts and replaces an exposed key once, without exposing the key to a lookup or replay", async () => {
  const exposed = "old-test-value";
  const id = await saveExposedApiKey(scope, "42", "Example", exposed);
  if (!id) throw new Error("Expected an enrolled item");
  expect(await saveExposedApiKey(scope, "42", "Example", exposed)).toBe(id);
  expect(await findVaultApiKey(scope, "example")).toEqual({
    id,
    hint: apiKeyRotationHint,
  });
  expect(await findVaultApiKey(other, "Example")).toBeUndefined();
  const rows = await database.select().from(schema.encryptedSecrets);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.encryptedValue).toMatch(/^v1\./u);
  expect(JSON.stringify(rows)).not.toContain(exposed);
  const ticket = randomUUID();
  await expect(
    replaceExposedApiKey(scope, id, { ...key, secret: exposed }, ticket)
  ).rejects.toThrow("Enter a newly issued key");
  await ensureScope(other);
  await expect(replaceExposedApiKey(other, id, key, ticket)).rejects.toThrow(
    "no longer awaiting replacement"
  );
  await replaceExposedApiKey(scope, id, key, ticket);
  await replaceExposedApiKey(scope, id, { ...key, secret: "replay" }, ticket);
  expect(await readVaultSecret(scope, id)).toBe(key.secret);
  expect(await findVaultApiKey(scope, "Example")).toEqual({ id, hint: "" });
  expect(
    await saveExposedApiKey(scope, "42", "Example", exposed)
  ).toBeUndefined();
  await expect(
    replaceExposedApiKey(scope, id, key, randomUUID())
  ).rejects.toThrow("no longer awaiting replacement");
  await deleteVaultItem(scope, id);
  expect(
    await saveExposedApiKey(scope, "42", "Example", exposed)
  ).toBeUndefined();
});

it("refuses to store an API key under the published development encryption key", async () => {
  vi.mocked(installation.getInstallationSecrets).mockResolvedValueOnce({
    version: 1,
    betterAuthSecret: "test",
    secretEncryptionKey: Buffer.alloc(32).toString("base64"),
  });
  await expect(saveVaultItems(scope, [key])).rejects.toThrow(
    "private installation secrets"
  );
});
