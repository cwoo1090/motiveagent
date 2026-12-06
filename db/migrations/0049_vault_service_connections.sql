CREATE TABLE "pending_vault_credentials" (
	"issuance_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"encrypted_value" text NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vault_enrollments" ADD COLUMN "credential_item_id" text;--> statement-breakpoint
ALTER TABLE "vault_enrollments" ADD COLUMN "encrypted_read_receipt" text;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "encrypted_connection_session" text;--> statement-breakpoint
ALTER TABLE "vault_items" ADD COLUMN "credential_verification" jsonb;--> statement-breakpoint
ALTER TABLE "pending_vault_credentials" ADD CONSTRAINT "pending_vault_credentials_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_vault_credentials_expiry_idx" ON "pending_vault_credentials" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "vault_enrollments" ADD CONSTRAINT "vault_enrollments_credential_item_id_vault_items_id_fk" FOREIGN KEY ("credential_item_id") REFERENCES "public"."vault_items"("id") ON DELETE cascade ON UPDATE no action;