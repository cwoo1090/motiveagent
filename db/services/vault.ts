import { sameCredentialService } from "@shared/vault/lookup";
import {
  pastedCredential,
  chatCredentialSchema,
} from "@shared/vault/chat-credential";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  apiKeyRotationHint,
  credentialKindSchema,
  credentialDeliverySetupSchema,
  credentialDeliveryRefSchema,
  issuedCredentialSchema,
  loginAccountHint,
  parsePaymentCardSecret,
  parseLoginVaultPayload,
  paymentCardBrand,
  vaultItemKindSchema,
  type VaultCreateItem,
} from "@shared/vault/schema";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  db,
  encryptedSecrets,
  pendingVaultCredentials,
  vaultEnrollments,
  vaultItems,
} from "@db";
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

const deliveryRequest = credentialDeliverySetupSchema.extend({
  issuanceId: z.uuid(),
  expiresAt: z.int().positive(),
});

// Use a distinct AAD from stored items. Only the issuing owner and workspace
// can resolve this reference, including the internal issuance ID.
function deliveryContext(scope: AccessScope) {
  return `credential-delivery/v1/${scope.userId}`;
}

export async function beginCredentialDelivery(
  scope: AccessScope,
  setup: z.input<typeof credentialDeliverySetupSchema>
) {
  const { secretEncryptionKey } = await getInstallationSecrets();
  requirePrivateApiKeyEncryption(secretEncryptionKey);
  const request = deliveryRequest.parse({
    ...setup,
    issuanceId: randomUUID(),
    expiresAt: Date.now() + 60 * 60_000,
  });
  const requestId = encryptVaultSecret(
    scope,
    deliveryContext(scope),
    JSON.stringify(request),
    secretEncryptionKey
  );
  return { requestId, service: request.service, expiresAt: request.expiresAt };
}

async function resolveCredentialDelivery(
  scope: AccessScope,
  requestId: string
) {
  const { secretEncryptionKey } = await getInstallationSecrets();
  requirePrivateApiKeyEncryption(secretEncryptionKey);
  try {
    credentialDeliveryRefSchema.parse({ requestId });
    const payload = decryptVaultSecret(
      scope,
      deliveryContext(scope),
      requestId,
      secretEncryptionKey
    );
    return deliveryRequest.parse(JSON.parse(payload));
  } catch {
    throw new Error("Invalid credential delivery request.");
  }
}

export async function validateWorkerCredentialRequest(
  scope: AccessScope,
  requestId: string
) {
  const request = await resolveCredentialDelivery(scope, requestId);
  if (request.saveBy !== "browser_worker" || request.expiresAt <= Date.now())
    throw new Error("An active worker credential delivery is required.");
  return request.credentialKind;
}

function issuanceDigest(
  scope: AccessScope,
  service: string,
  issuanceId: string
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "issued",
        scope.workspaceId,
        service,
        issuanceId.toLowerCase(),
      ])
    )
    .digest("hex");
}

export async function checkCredentialDelivery(
  scope: AccessScope,
  requestId: string
) {
  const { service, issuanceId, expiresAt } = await resolveCredentialDelivery(
    scope,
    requestId
  );
  const digest = issuanceDigest(scope, service, issuanceId);
  const committed = await committedIssuance(db, scope, digest);
  if (committed?.value)
    return { status: "stored" as const, service, handle: `issued-${digest}` };
  if (committed) return { status: "removed" as const, service };
  return {
    status:
      expiresAt <= Date.now() ? ("expired" as const) : ("not_stored" as const),
    service,
  };
}

export async function storeBrowserCredentialDelivery(
  scope: AccessScope,
  requestId: string,
  credential: z.input<typeof issuedCredentialSchema>["credential"]
) {
  const request = await resolveCredentialDelivery(scope, requestId);
  if (
    request.saveBy !== "browser_worker" ||
    request.expiresAt <= Date.now() ||
    credential.kind !== request.credentialKind
  )
    throw new Error("This request cannot accept the copied credential.");
  const { secretEncryptionKey } = await getInstallationSecrets();
  const record = issuedRecord(
    scope,
    {
      issuanceId: request.issuanceId,
      service: request.service,
      credential,
    },
    secretEncryptionKey
  );
  await ensureScope(scope);
  return db.transaction((tx) =>
    commitIssuedRecord(tx, scope, record, secretEncryptionKey)
  );
}

// Connectors call this with an issuance result delivered to the server. The
// receipt is safe to relay to the agent once the database transaction commits.
export async function saveIssuedCredential(
  scope: AccessScope,
  input: z.input<typeof issuedCredentialSchema>
) {
  const { secretEncryptionKey } = await getInstallationSecrets();
  requirePrivateApiKeyEncryption(secretEncryptionKey);
  const record = issuedRecord(scope, input, secretEncryptionKey);
  await ensureScope(scope);
  return db.transaction((tx) =>
    commitIssuedRecord(tx, scope, record, secretEncryptionKey)
  );
}

type VaultTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function issuedRecord(
  scope: AccessScope,
  input: z.input<typeof issuedCredentialSchema>,
  encryptionKey: string
) {
  const parsed = issuedCredentialSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid issued credential.");
  const { credential, issuanceId, service } = parsed.data;
  const digest = issuanceDigest(scope, service, issuanceId);
  const id = `issued-${digest}`;
  const secret = JSON.stringify({ version: 1, ...credential });
  return {
    service,
    digest,
    encryptedValue: encryptVaultSecret(scope, id, secret, encryptionKey),
  };
}

async function committedIssuance(
  tx: Pick<VaultTransaction, "select">,
  scope: AccessScope,
  digest: string
) {
  const [item] = await tx
    .select({ value: encryptedSecrets.encryptedValue })
    .from(vaultEnrollments)
    .leftJoin(
      vaultItems,
      and(
        eq(vaultItems.workspaceId, vaultEnrollments.workspaceId),
        eq(vaultItems.id, `issued-${digest}`)
      )
    )
    .leftJoin(
      encryptedSecrets,
      and(
        eq(encryptedSecrets.workspaceId, vaultItems.workspaceId),
        eq(encryptedSecrets.id, vaultItems.id),
        eq(encryptedSecrets.namespace, "vault")
      )
    )
    .where(
      and(
        eq(vaultEnrollments.id, digest.slice(0, 32)),
        eq(vaultEnrollments.workspaceId, scope.workspaceId)
      )
    );
  return item;
}

async function commitIssuedRecord(
  tx: VaultTransaction,
  scope: AccessScope,
  { service, digest, encryptedValue }: ReturnType<typeof issuedRecord>,
  encryptionKey: string
) {
  const id = `issued-${digest}`;
  const workspaceId = scope.workspaceId;
  const stored = await writeVaultRecords(
    tx,
    scope,
    [
      {
        item: { id, workspaceId, kind: "token", label: service, account: "" },
        secret: { id, workspaceId, namespace: "vault", encryptedValue },
      },
    ],
    digest.slice(0, 32)
  );
  if (!stored) {
    // Replaying a delivery after deletion must not resurrect it or report it saved.
    const existing = await committedIssuance(tx, scope, digest);
    if (
      !existing?.value ||
      decryptVaultSecret(scope, id, existing.value, encryptionKey) !==
        decryptVaultSecret(scope, id, encryptedValue, encryptionKey)
    )
      throw new Error(
        "This issuance receipt no longer matches a stored credential."
      );
  }
  return { status: "stored" as const, service, handle: id };
}

const pastedBundle = z.object({
  value: chatCredentialSchema,
  service: z.string().optional(),
  unordered: z.boolean(),
  conversation: z.string().optional(),
});

const usedChatInput = z.object({
  savedId: z.string(),
  kind: credentialKindSchema,
  service: z.string(),
  conversation: z.string().optional(),
});

export async function stagePastedCredential(
  scope: AccessScope,
  text: string,
  sourceId: string,
  conversation?: string
) {
  const parsed = pastedCredential(text);
  if (!parsed) return text;
  if (parsed.kind === "ambiguous")
    return "입력된 비공개 값들의 역할을 판별할 수 없습니다. 현재 서비스에 맞는 보안 입력 폼을 사용해 주세요.";
  if (parsed.kind === "discard")
    return "사용자가 자격증명 보관을 원하지 않아 비공개 값을 제외했습니다.";
  const digest = createHash("sha256")
    .update(JSON.stringify(["chat-credential", scope.workspaceId, sourceId]))
    .digest("hex")
    .slice(0, 32);
  const id =
    digest.slice(0, 8) +
    "-" +
    digest.slice(8, 12) +
    "-4" +
    digest.slice(13, 16) +
    "-8" +
    digest.slice(17, 20) +
    "-" +
    digest.slice(20);
  const { secretEncryptionKey } = await getInstallationSecrets();
  requirePrivateApiKeyEncryption(secretEncryptionKey);
  const payload = pastedBundle.parse({ ...parsed, conversation });
  await ensureScope(scope);
  await db.transaction(async (tx) => {
    await tx
      .delete(pendingVaultCredentials)
      .where(lte(pendingVaultCredentials.expiresAt, new Date()));
    await tx
      .insert(pendingVaultCredentials)
      .values({
        issuanceId: id,
        workspaceId: scope.workspaceId,
        expiresAt: new Date(Date.now() + 30 * 60_000),
        encryptedValue: encryptVaultSecret(
          scope,
          "chat-input/" + id,
          JSON.stringify(payload),
          secretEncryptionKey
        ),
      })
      .onConflictDoNothing();
  });
  return [
    parsed.remainder,
    `[Private credential received: chatCredentialId=${id}, credentialKind=${parsed.value.kind}${parsed.service ? ", issuer=" + parsed.service : ""}. Values withheld.]`,
  ].join("\n");
}

export async function readPastedCredential(
  scope: AccessScope,
  id: string,
  conversation?: string
) {
  const [row] = await db
    .select()
    .from(pendingVaultCredentials)
    .where(
      and(
        eq(pendingVaultCredentials.issuanceId, id),
        eq(pendingVaultCredentials.workspaceId, scope.workspaceId)
      )
    );
  if (!row || row.expiresAt <= new Date())
    throw new Error(
      "The private input expired. Use the saved key or open a new Vault form."
    );
  const { secretEncryptionKey } = await getInstallationSecrets();
  const bundle = z
    .union([usedChatInput, pastedBundle])
    .parse(
      JSON.parse(
        decryptVaultSecret(
          scope,
          "chat-input/" + id,
          row.encryptedValue,
          secretEncryptionKey
        )
      )
    );
  if (bundle.conversation && bundle.conversation !== conversation)
    throw new Error("This private input belongs to a different conversation.");
  if ("savedId" in bundle) return bundle;
  return {
    kind: bundle.value.kind,
    service: bundle.service,
    unordered: bundle.unordered,
  };
}

export async function savePastedCredential(
  scope: AccessScope,
  id: string,
  service: string,
  kind: z.infer<typeof issuedCredentialSchema>["credential"]["kind"],
  swap?: boolean
) {
  const { secretEncryptionKey } = await getInstallationSecrets();
  const digest = issuanceDigest(scope, service, id);
  return db.transaction(async (tx) => {
    // A retried delivery cannot bind the same private input to a second issuer,
    // even after its temporary row expires or a caller retries concurrently.
    const bindingId = createHash("sha256")
      .update("chat-issuer/" + scope.workspaceId + "/" + id)
      .digest("hex")
      .slice(0, 32);
    const [claim] = await tx
      .insert(vaultEnrollments)
      .values({ id: bindingId, workspaceId: scope.workspaceId })
      .onConflictDoNothing()
      .returning({ id: vaultEnrollments.id });
    if (!claim) {
      if ((await committedIssuance(tx, scope, digest))?.value)
        return "issued-" + digest;
      throw new Error("The private input was already used.");
    }
    const filter = and(
      eq(pendingVaultCredentials.workspaceId, scope.workspaceId),
      eq(pendingVaultCredentials.issuanceId, id)
    );
    const [row] = await tx
      .select()
      .from(pendingVaultCredentials)
      .where(filter)
      .for("update");
    if (!row) {
      if ((await committedIssuance(tx, scope, digest))?.value)
        return "issued-" + digest;
      throw new Error("The private input is no longer available.");
    }
    if (row.expiresAt <= new Date())
      throw new Error("The private input expired.");
    const bundle = pastedBundle.parse(
      JSON.parse(
        decryptVaultSecret(
          scope,
          "chat-input/" + id,
          row.encryptedValue,
          secretEncryptionKey
        )
      )
    );
    if (
      (bundle.service && !sameCredentialService(bundle.service, service)) ||
      bundle.value.kind !== kind ||
      (bundle.unordered && swap === undefined) ||
      (!bundle.unordered && swap)
    )
      throw new Error("The private input does not match this connection.");
    const credential =
      bundle.value.kind === "client_credentials" && swap
        ? {
            ...bundle.value,
            client_id: bundle.value.client_secret,
            client_secret: bundle.value.client_id,
          }
        : bundle.value;
    const receipt = await commitIssuedRecord(
      tx,
      scope,
      issuedRecord(
        scope,
        { issuanceId: id, service, credential },
        secretEncryptionKey
      ),
      secretEncryptionKey
    );
    await tx
      .update(pendingVaultCredentials)
      .set({
        encryptedValue: encryptVaultSecret(
          scope,
          "chat-input/" + id,
          JSON.stringify({
            savedId: receipt.handle,
            service,
            kind,
            conversation: bundle.conversation,
          }),
          secretEncryptionKey
        ),
      })
      .where(filter);
    return receipt.handle;
  });
}

export async function findVaultApiKey(
  scope: AccessScope,
  service: string,
  id?: string
) {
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
        id === undefined ? undefined : eq(vaultItems.id, id),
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
  await insertVaultItems(
    scope,
    inputs.map((input) => ({ id: randomUUID(), input })),
    enrollmentId
  );
}

async function insertVaultItems(
  scope: AccessScope,
  items: { id: string; input: VaultCreateItem }[],
  enrollmentId?: string
) {
  await ensureScope(scope);
  const { secretEncryptionKey } = await getInstallationSecrets();
  if (items.some(({ input }) => input.kind === "token"))
    requirePrivateApiKeyEncryption(secretEncryptionKey);
  const records = items.map(({ id, input }) => {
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
  return db.transaction((tx) =>
    writeVaultRecords(tx, scope, records, enrollmentId)
  );
}

async function writeVaultRecords(
  tx: VaultTransaction,
  scope: AccessScope,
  records: {
    item: typeof vaultItems.$inferInsert;
    secret: typeof encryptedSecrets.$inferInsert;
  }[],
  enrollmentId?: string
) {
  if (enrollmentId) {
    const claimed = await tx
      .insert(vaultEnrollments)
      .values({ workspaceId: scope.workspaceId, id: enrollmentId })
      .onConflictDoNothing()
      .returning({ id: vaultEnrollments.id });
    if (!claimed.length) return false;
  }
  await tx
    .insert(encryptedSecrets)
    .values(records.map((record) => record.secret));
  await tx.insert(vaultItems).values(records.map((record) => record.item));
  return true;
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

export function encryptVaultSecret(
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

export function decryptVaultSecret(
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
