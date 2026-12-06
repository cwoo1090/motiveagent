import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  apiKeyRotationHint,
  loginAccountHint,
  parsePaymentCardSecret,
  parseLoginVaultPayload,
  paymentCardBrand,
  vaultItemKindSchema,
  type VaultCreateItem,
} from "@shared/vault/schema";
import type { AccessScope } from "@shared/identity/access-scope";
import { db, encryptedSecrets, vaultEnrollments, vaultItems } from "@db";
import {
  deleteEncryptedSecret,
  readEncryptedSecret,
} from "@db/services/secrets";
import { ensureScope } from "@db/services/scope";
import { getInstallationSecrets } from "@db/services/installation-secrets";

const vaultRecordSchema = z.object({
  account: z.string(),
  createdAt: z.string(),
  id: z.string(),
  kind: vaultItemKindSchema,
  label: z.string(),
  updatedAt: z.string(),
});

const selection = {
  account: vaultItems.account,
  createdAt: vaultItems.createdAt,
  id: vaultItems.id,
  kind: vaultItems.kind,
  label: vaultItems.label,
  updatedAt: vaultItems.updatedAt,
};

export async function listVaultItems(scope: AccessScope) {
  return vaultRecordSchema
    .array()
    .parse(
      (
        await db
          .select(selection)
          .from(vaultItems)
          .where(eq(vaultItems.workspaceId, scope.workspaceId))
          .orderBy(desc(vaultItems.updatedAt))
      ).map(serializeVaultRecord)
    );
}

export async function readVaultItems(scope: AccessScope) {
  await ensureScope(scope);
  const records = await listVaultItems(scope);
  return Promise.all(
    records.map(async (record) =>
      Object.assign({}, record, {
        hasSecret: await hasVaultSecret(scope, record.id),
      })
    )
  );
}

export async function readVaultItem(scope: AccessScope, id: string) {
  const rows = await db
    .select(selection)
    .from(vaultItems)
    .where(
      and(eq(vaultItems.workspaceId, scope.workspaceId), eq(vaultItems.id, id))
    )
    .limit(1);
  return vaultRecordSchema
    .optional()
    .parse(rows[0] ? serializeVaultRecord(rows[0]) : undefined);
}

export async function deleteVaultItem(scope: AccessScope, id: string) {
  const rows = await db
    .delete(vaultItems)
    .where(
      and(eq(vaultItems.workspaceId, scope.workspaceId), eq(vaultItems.id, id))
    )
    .returning({ id: vaultItems.id });
  if (rows.length === 0) return false;
  await deleteEncryptedSecret(scope, id);
  return true;
}

export async function saveVaultItem(
  scope: AccessScope,
  input: VaultCreateItem
) {
  await saveVaultItems(scope, [input]);
}

// The root agent only needs to know whether this service already has a key.
export async function findVaultApiKey(scope: AccessScope, service: string) {
  const [item] = await db
    .select({ id: vaultItems.id, hint: vaultItems.account })
    .from(vaultItems)
    .innerJoin(
      encryptedSecrets,
      and(
        eq(encryptedSecrets.workspaceId, vaultItems.workspaceId),
        eq(encryptedSecrets.id, vaultItems.id),
        eq(encryptedSecrets.namespace, "vault")
      )
    )
    .where(
      and(
        eq(vaultItems.workspaceId, scope.workspaceId),
        eq(vaultItems.kind, "token"),
        sql`lower(${vaultItems.label}) = lower(${service})`
      )
    )
    .orderBy(
      sql`${vaultItems.account} = ${apiKeyRotationHint}`,
      desc(vaultItems.updatedAt)
    )
    .limit(1);
  return item;
}

export async function saveExposedApiKey(
  scope: AccessScope,
  messageId: string,
  service: string,
  value: string
) {
  const digest = createHash("sha256")
    .update("telegram-api-key\0" + scope.workspaceId + "\0" + messageId)
    .digest("hex");
  const id = "exposed-" + digest;
  const { secretEncryptionKey } = await getInstallationSecrets();
  requirePrivateApiKeyEncryption(secretEncryptionKey);
  await ensureScope(scope);
  return db.transaction(async (tx) => {
    // PostgreSQL accepts a 32-hex-digit UUID. Keep the receipt even if the user removes the item.
    const [claim] = await tx
      .insert(vaultEnrollments)
      .values({ workspaceId: scope.workspaceId, id: digest.slice(0, 32) })
      .onConflictDoNothing()
      .returning({ id: vaultEnrollments.id });
    if (!claim) {
      const [pending] = await tx
        .select({ id: vaultItems.id })
        .from(vaultItems)
        .where(
          and(
            eq(vaultItems.workspaceId, scope.workspaceId),
            eq(vaultItems.id, id),
            eq(vaultItems.account, apiKeyRotationHint)
          )
        );
      return pending?.id;
    }
    await tx.insert(vaultItems).values({
      workspaceId: scope.workspaceId,
      id,
      kind: "token",
      label: service,
      account: apiKeyRotationHint,
    });
    await tx.insert(encryptedSecrets).values({
      workspaceId: scope.workspaceId,
      id,
      namespace: "vault",
      encryptedValue: encryptVaultSecret(scope, id, value, secretEncryptionKey),
    });
    return id;
  });
}

export async function replaceExposedApiKey(
  scope: AccessScope,
  id: string,
  input: VaultCreateItem,
  enrollmentId: string
) {
  const { secretEncryptionKey } = await getInstallationSecrets();
  requirePrivateApiKeyEncryption(secretEncryptionKey);
  await db.transaction(async (tx) => {
    const [claimed] = await tx
      .insert(vaultEnrollments)
      .values({ workspaceId: scope.workspaceId, id: enrollmentId })
      .onConflictDoNothing()
      .returning({ id: vaultEnrollments.id });
    if (!claimed) return;
    const [item] = await tx
      .update(vaultItems)
      .set({ account: "", label: input.label, updatedAt: new Date() })
      .where(
        and(
          eq(vaultItems.workspaceId, scope.workspaceId),
          eq(vaultItems.kind, "token"),
          eq(vaultItems.id, id),
          eq(vaultItems.account, apiKeyRotationHint)
        )
      )
      .returning({ id: vaultItems.id });
    if (!item)
      throw new Error("This API key is no longer awaiting replacement.");
    const secretRow = and(
      eq(encryptedSecrets.workspaceId, scope.workspaceId),
      eq(encryptedSecrets.namespace, "vault"),
      eq(encryptedSecrets.id, id)
    );
    const [old] = await tx
      .select({ value: encryptedSecrets.encryptedValue })
      .from(encryptedSecrets)
      .where(secretRow);
    if (
      !old ||
      decryptVaultSecret(scope, id, old.value, secretEncryptionKey) ===
        input.secret
    )
      throw new Error("Enter a newly issued key.");
    await tx
      .update(encryptedSecrets)
      .set({
        encryptedValue: encryptVaultSecret(
          scope,
          id,
          input.secret,
          secretEncryptionKey
        ),
        updatedAt: new Date(),
      })
      .where(secretRow);
  });
}

export async function saveVaultItems(
  scope: AccessScope,
  inputs: VaultCreateItem[],
  enrollmentId?: string
) {
  await ensureScope(scope);
  const { secretEncryptionKey } = await getInstallationSecrets();
  if (inputs.some((item) => item.kind === "token"))
    requirePrivateApiKeyEncryption(secretEncryptionKey);
  const records = inputs.map((input) => {
    const id = randomUUID();
    return {
      item: {
        id,
        workspaceId: scope.workspaceId,
        kind: input.kind,
        label: input.label,
        account: vaultAccountHint(input),
      },
      secret: {
        id,
        workspaceId: scope.workspaceId,
        namespace: "vault" as const,
        encryptedValue: encryptVaultSecret(
          scope,
          id,
          input.secret,
          secretEncryptionKey
        ),
      },
    };
  });
  await db.transaction(async (tx) => {
    if (enrollmentId) {
      const claimed = await tx
        .insert(vaultEnrollments)
        .values({ workspaceId: scope.workspaceId, id: enrollmentId })
        .onConflictDoNothing()
        .returning({ id: vaultEnrollments.id });
      if (!claimed.length) return;
    }
    await tx
      .insert(encryptedSecrets)
      .values(records.map((record) => record.secret));
    await tx.insert(vaultItems).values(records.map((record) => record.item));
  });
}

export async function readVaultSecret(scope: AccessScope, id: string) {
  const encrypted = await readEncryptedSecret(scope, id);
  if (!encrypted) return undefined;
  const { secretEncryptionKey } = await getInstallationSecrets();
  return decryptVaultSecret(scope, id, encrypted, secretEncryptionKey);
}

export async function hasVaultSecret(scope: AccessScope, id: string) {
  return (await readEncryptedSecret(scope, id)) !== undefined;
}

function vaultAccountHint(input: VaultCreateItem) {
  switch (input.kind) {
    case "login": {
      const payload = parseLoginVaultPayload(input.secret);
      if (!payload)
        throw new Error("The saved login is incomplete or invalid.");
      return loginAccountHint(
        payload.identifier,
        "origin" in payload ? payload.origin : undefined
      );
    }
    case "payment": {
      const card = parsePaymentCardSecret(input.secret);
      return `${paymentCardBrand(card.number)} · •••• ${card.number.slice(-4)}`;
    }
    case "address":
    case "contact":
    case "token":
      return "";
  }
  throw new Error("Unsupported vault item kind.");
}

// The local all-zero development key is public and cannot protect a real API credential.
function requirePrivateApiKeyEncryption(key: string) {
  if (Buffer.from(key, "base64").every((byte) => byte === 0))
    throw new Error(
      "Configure private installation secrets before storing API keys."
    );
}

function encryptVaultSecret(
  scope: AccessScope,
  id: string,
  value: string,
  secretEncryptionKey: string
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(secretEncryptionKey, "base64"),
    iv
  );
  cipher.setAAD(vaultSecretAad(scope, id));
  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

function decryptVaultSecret(
  scope: AccessScope,
  id: string,
  value: string,
  secretEncryptionKey: string
) {
  const [version, encodedIv, encodedTag, encodedCiphertext] = value.split(".");
  if (version !== "v1" || !encodedIv || !encodedTag || !encodedCiphertext) {
    throw new Error("The stored secret uses an unsupported format.");
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(secretEncryptionKey, "base64"),
    Buffer.from(encodedIv, "base64url")
  );
  decipher.setAAD(vaultSecretAad(scope, id));
  decipher.setAuthTag(Buffer.from(encodedTag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function vaultSecretAad(scope: AccessScope, id: string) {
  return Buffer.from(`${scope.workspaceId}\u0000vault\u0000${id}`);
}

function serializeVaultRecord<T extends { createdAt: Date; updatedAt: Date }>(
  record: T
) {
  return {
    ...record,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}
