CREATE TABLE "personal_notes" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"content" jsonb,
	"last_operation_id" text NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personal_notes_workspace_id_user_id_scope_key_id_pk" PRIMARY KEY("workspace_id","user_id","scope_key","id"),
	CONSTRAINT "personal_notes_revision_check" CHECK ("personal_notes"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "personal_notes" ADD CONSTRAINT "personal_notes_membership_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personal_notes_recent_idx" ON "personal_notes" USING btree ("workspace_id","user_id","scope_key","updated_at" DESC NULLS LAST,"id") WHERE "personal_notes"."content" is not null;