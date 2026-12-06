import { relations, sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import {
  vaultItemKinds,
  type CredentialVerification,
} from "@shared/vault/schema";
import { workspaces } from "./workspaces";

export const vaultItems = pgTable(
  "vault_items",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    kind: text("kind", { enum: vaultItemKinds }).notNull(),
    label: text("label").notNull(),
    account: text("account").notNull(),
    encryptedConnectionSession: text("encrypted_connection_session"),
    credentialVerification: jsonb(
      "credential_verification"
    ).$type<CredentialVerification>(),
    createdAt: timestamp("created_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "vault_items_workspace_id_fkey",
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }).onDelete("cascade"),
    check(
      "vault_items_kind_check",
      sql`${table.kind} IN ('login', 'payment', 'address', 'contact', 'phone', 'identity', 'token')`
    ),
    index("vault_items_workspace_updated_idx").on(
      table.workspaceId,
      table.updatedAt.desc().nullsFirst()
    ),
  ]
);

export const encryptedSecrets = pgTable(
  "encrypted_secrets",
  {
    workspaceId: text("workspace_id").notNull(),
    namespace: text("namespace", { enum: ["vault"] }).notNull(),
    id: text("id").notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    updatedAt: timestamp("updated_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.namespace, table.id],
      name: "encrypted_secrets_pkey",
    }),
    foreignKey({
      name: "encrypted_secrets_workspace_id_fkey",
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }).onDelete("cascade"),
    check(
      "encrypted_secrets_namespace_check",
      sql`${table.namespace} = 'vault'`
    ),
  ]
);

export const vaultItemsRelations = relations(vaultItems, ({ one }) => ({
  workspace: one(workspaces, {
    fields: [vaultItems.workspaceId],
    references: [workspaces.id],
  }),
}));

export const encryptedSecretsRelations = relations(
  encryptedSecrets,
  ({ one }) => ({
    workspace: one(workspaces, {
      fields: [encryptedSecrets.workspaceId],
      references: [workspaces.id],
    }),
  })
);

// A Mini App launch can submit exactly one enrollment, including a bulk import.
export const vaultEnrollments = pgTable("vault_enrollments", {
  credentialItemId: text("credential_item_id").references(() => vaultItems.id, {
    onDelete: "cascade",
  }),
  encryptedReadReceipt: text("encrypted_read_receipt"),
  id: uuid("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
});

export const pendingVaultCredentials = pgTable(
  "pending_vault_credentials",
  {
    issuanceId: uuid("issuance_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    encryptedValue: text("encrypted_value").notNull(),
    expiresAt: timestamp("expires_at", {
      mode: "date",
      precision: 3,
      withTimezone: true,
    }).notNull(),
  },
  (table) => [index("pending_vault_credentials_expiry_idx").on(table.expiresAt)]
);
