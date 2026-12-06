CREATE TABLE "telegram_deliveries" (
	"chat_id" text NOT NULL,
	"delivery_id" text NOT NULL,
	"message_id" text,
	CONSTRAINT "telegram_deliveries_chat_id_delivery_id_pk" PRIMARY KEY("chat_id","delivery_id")
);
--> statement-breakpoint
CREATE TABLE "vault_enrollments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vault_enrollments" ADD CONSTRAINT "vault_enrollments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "telegram_deliveries_message_idx" ON "telegram_deliveries" USING btree ("chat_id","message_id");