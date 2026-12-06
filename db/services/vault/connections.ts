import { randomUUID } from "node:crypto";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db, encryptedSecrets, vaultEnrollments, vaultItems } from "@db";
import { getInstallationSecrets } from "@db/services/installation-secrets";
import {
  decryptVaultSecret,
  encryptVaultSecret,
  readPastedCredential,
  savePastedCredential,
  readVaultSecret,
  saveIssuedCredential,
} from "@db/services/vault";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  credentialService,
  sameCredentialService,
  connectionLookupSchema,
} from "@shared/vault/lookup";
import {
  apiKeyRotationHint,
  credentialVerificationSchema,
  issuedCredentialSchema,
  type credentialSubmissionSchema,
  type CredentialVerification,
  type existingCredentialSetupSchema,
} from "@shared/vault/schema";
import { queryConnection } from "./reads";
import { tossSessionSchema } from "./reads/toss";

type Setup = z.infer<typeof existingCredentialSetupSchema>;
const [single, pair] = issuedCredentialSchema.shape.credential.options;
const storedCredential = z.discriminatedUnion("kind", [
  single.extend({ version: z.literal(1) }),
  pair.extend({ version: z.literal(1) }),
]);
function storedValue(id: string, secret: string | undefined) {
  if (!secret) return undefined;
  if (!id.startsWith("issued-"))
    return { kind: "api_key" as const, value: secret };
  try {
    return storedCredential.safeParse(JSON.parse(secret)).data;
  } catch {
    return undefined;
  }
}
function matchingItem(scope: AccessScope, label: string) {
  const service = credentialService(label);
  const names = service?.aliases.map((name) => sql`${name}`);
  return and(
    eq(vaultItems.workspaceId, scope.workspaceId),
    eq(vaultItems.kind, "token"),
    ne(vaultItems.account, apiKeyRotationHint),
    names
      ? sql`lower(replace(${vaultItems.label},' ','')) in (${sql.join(names, sql`, `)})`
      : sql`lower(${vaultItems.label})=lower(${label})`
  );
}
const readReceipt = z.object({
  lookup: connectionLookupSchema.optional(),
  verification: credentialVerificationSchema,
});
export async function prepareExistingCredential(
  scope: AccessScope,
  input: Setup,
  conversation?: string
) {
  if (/^(?:alpaca|알파카)(?:\s*(?:markets|증권))?$/iu.test(input.label.trim()))
    return {
      status: "needs_clarification" as const,
      message:
        "Resolve whether the user means Alpaca Paper or Alpaca Live from the conversation, or ask which account they intend.",
    };
  const service = credentialService(input.label);
  const setup = { ...input, label: service?.name ?? input.label };
  const issuanceId = randomUUID();
  if (setup.chatCredentialId) {
    const staged = await readPastedCredential(
      scope,
      setup.chatCredentialId,
      conversation
    );
    if (
      staged.kind !== setup.credentialKind ||
      (staged.service && !sameCredentialService(staged.service, setup.label))
    )
      throw new Error(
        "Check the service and credential type against the user's connection context."
      );
    if ("savedId" in staged && staged.savedId) {
      const form = { ...setup, issuanceId: setup.chatCredentialId };
      const [prior] = await db
        .select({ value: vaultEnrollments.encryptedReadReceipt })
        .from(vaultEnrollments)
        .where(
          and(
            eq(vaultEnrollments.id, form.issuanceId),
            eq(vaultEnrollments.workspaceId, scope.workspaceId),
            eq(vaultEnrollments.credentialItemId, staged.savedId)
          )
        );
      if (prior?.value) {
        const { secretEncryptionKey } = await getInstallationSecrets();
        const result = readReceipt.parse(
          JSON.parse(
            decryptVaultSecret(
              scope,
              "connection-read/" + staged.savedId + "/" + form.issuanceId,
              prior.value,
              secretEncryptionKey
            )
          )
        );
        if (JSON.stringify(result.lookup) === JSON.stringify(form.lookup))
          return {
            status: "already_saved" as const,
            verification: result.verification,
          };
      }
      const nextForm = {
        ...setup,
        chatCredentialId: undefined,
        issuanceId,
        savedId: staged.savedId,
      };
      const next = await runSavedLookup(scope, nextForm, staged.savedId, false);
      return next
        ? { status: "already_saved" as const, verification: next }
        : { form: nextForm };
    }
    const form = {
      ...setup,
      issuanceId: setup.chatCredentialId,
      ...("unordered" in staged &&
        staged.unordered && { unordered: true as const }),
    };
    // An issuer-specific GitHub token authenticates a read without rotating a session.
    // When the issuer is inferred, the owner first sees the destination and lookup.
    if (staged.service && service && !service.tokenExchange) {
      const verification = await submitExistingCredential(scope, { form });
      return { status: "already_saved" as const, verification };
    }
    return { form };
  }
  const items = await db
    .select({
      id: vaultItems.id,
      verification: vaultItems.credentialVerification,
      session: vaultItems.encryptedConnectionSession,
    })
    .from(vaultItems)
    .where(matchingItem(scope, setup.label))
    .orderBy(desc(vaultItems.updatedAt));
  // oxlint-disable eslint/no-await-in-loop -- Stop at the newest compatible item. Older secrets should remain unopened.
  for (const item of items) {
    if (
      storedValue(item.id, await readVaultSecret(scope, item.id))?.kind !==
      setup.credentialKind
    )
      continue;
    const verification = credentialVerificationSchema.safeParse(
      item.verification
    ).data;
    if (verification?.status === "rejected")
      return { verification, form: { ...setup, issuanceId } };
    const form = { ...setup, issuanceId, savedId: item.id };
    if ((service && !service.tokenExchange) || item.session) {
      const fresh = await runSavedLookup(scope, form, item.id, false);
      if (fresh)
        return { status: "already_saved" as const, verification: fresh };
    }
    if (!service && verification?.status === "unsupported")
      return { status: "already_saved" as const, verification };
    return { verification, form };
  }
  // oxlint-enable eslint/no-await-in-loop
  return { form: { ...setup, issuanceId } };
}

type Form = z.infer<typeof credentialSubmissionSchema>["form"];
async function runSavedLookup(
  scope: AccessScope,
  form: Form,
  id: string,
  allowTokenIssue: boolean
) {
  const { secretEncryptionKey: key } = await getInstallationSecrets();
  return db.transaction(async (tx) => {
    const match = and(matchingItem(scope, form.label), eq(vaultItems.id, id));
    const [item] = await tx
      .select({
        session: vaultItems.encryptedConnectionSession,
        verification: vaultItems.credentialVerification,
        ciphertext: encryptedSecrets.encryptedValue,
      })
      .from(vaultItems)
      .innerJoin(
        encryptedSecrets,
        and(
          eq(encryptedSecrets.workspaceId, vaultItems.workspaceId),
          eq(encryptedSecrets.id, vaultItems.id),
          eq(encryptedSecrets.namespace, "vault")
        )
      )
      .where(match)
      .for("update", { of: vaultItems });
    if (!item) throw new Error("The saved credential is unavailable.");
    const credential = storedValue(
      id,
      decryptVaultSecret(scope, id, item.ciphertext, key)
    );
    if (credential?.kind !== form.credentialKind)
      throw new Error("The saved credential is unavailable.");
    const aad = "connection-read/" + id + "/" + form.issuanceId;
    const session = item.session
      ? tossSessionSchema.parse(
          JSON.parse(
            decryptVaultSecret(
              scope,
              "connection-session/" + id,
              item.session,
              key
            )
          )
        )
      : undefined;
    if (
      !allowTokenIssue &&
      credentialService(form.label)?.tokenExchange &&
      (!session || session.expiresAt <= Date.now() + 10_000)
    )
      return undefined;
    const [claimed] = await tx
      .insert(vaultEnrollments)
      .values({
        workspaceId: scope.workspaceId,
        id: form.issuanceId,
        credentialItemId: id,
      })
      .onConflictDoNothing()
      .returning({ id: vaultEnrollments.id });
    const receiptKey = and(
      eq(vaultEnrollments.id, form.issuanceId),
      eq(vaultEnrollments.workspaceId, scope.workspaceId),
      eq(vaultEnrollments.credentialItemId, id)
    );
    if (!claimed) {
      const [prior] = await tx
        .select({ value: vaultEnrollments.encryptedReadReceipt })
        .from(vaultEnrollments)
        .where(receiptKey);
      if (!prior?.value) {
        // Enrollment links used before read receipts existed can still show
        // their saved authentication status without repeating the exchange.
        const [legacy] = await tx
          .select({ itemId: vaultEnrollments.credentialItemId })
          .from(vaultEnrollments)
          .where(
            and(
              eq(vaultEnrollments.id, form.issuanceId),
              eq(vaultEnrollments.workspaceId, scope.workspaceId)
            )
          );
        if (legacy?.itemId === null && !form.lookup && item.verification)
          return credentialVerificationSchema.parse(item.verification);
        throw new Error("This connection request has already been used.");
      }
      const result = readReceipt.parse(
        JSON.parse(decryptVaultSecret(scope, aad, prior.value, key))
      );
      if (JSON.stringify(result.lookup) !== JSON.stringify(form.lookup))
        throw new Error("This request belongs to a different lookup.");
      return result.verification;
    }
    const result = await queryConnection(
      form.label,
      credential,
      form.lookup,
      session,
      allowTokenIssue
    );
    const verification = credentialVerificationSchema.parse(
      result.verification
    );
    await tx
      .update(vaultItems)
      .set({
        credentialVerification: {
          status: verification.status,
          checkedAt: verification.checkedAt,
        },
        encryptedConnectionSession: result.session
          ? encryptVaultSecret(
              scope,
              "connection-session/" + id,
              JSON.stringify(result.session),
              key
            )
          : null,
      })
      .where(match);
    await tx
      .update(vaultEnrollments)
      .set({
        encryptedReadReceipt: encryptVaultSecret(
          scope,
          aad,
          JSON.stringify({ lookup: form.lookup, verification }),
          key
        ),
      })
      .where(receiptKey);
    return verification;
  });
}
export async function submitExistingCredential(
  scope: AccessScope,
  { form, credential, swap }: z.infer<typeof credentialSubmissionSchema>
): Promise<CredentialVerification> {
  let id = form.savedId;
  if (form.chatCredentialId) {
    if (id || credential || form.chatCredentialId !== form.issuanceId)
      throw new Error("Invalid private input request.");
    id = await savePastedCredential(
      scope,
      form.chatCredentialId,
      form.label,
      form.credentialKind,
      swap
    );
  } else if (id) {
    if (credential)
      throw new Error("This request uses an existing vault item.");
  } else {
    if (credential?.kind !== form.credentialKind)
      throw new Error("The credential does not match the requested type.");
    id = (
      await saveIssuedCredential(scope, {
        service: form.label,
        issuanceId: form.issuanceId,
        credential,
      })
    ).handle;
  }
  const result = await runSavedLookup(scope, form, id, true);
  if (!result) throw new Error("The saved credential is unavailable.");
  return result;
}
