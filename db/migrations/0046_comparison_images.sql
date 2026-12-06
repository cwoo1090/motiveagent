CREATE TABLE IF NOT EXISTS "comparison_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"call_id" text NOT NULL,
	"spec" jsonb NOT NULL,
	"png" text,
	"lease_until" timestamp (3) with time zone,
	CONSTRAINT "comparison_images_call_key" UNIQUE("workspace_id","user_id","session_id","call_id"),
	CONSTRAINT "comparison_images_membership_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "chat_tasks" ADD COLUMN IF NOT EXISTS "comparison_image_id" uuid
	CONSTRAINT "chat_tasks_comparison_image_id_comparison_images_id_fk" REFERENCES "public"."comparison_images"("id") ON DELETE set null ON UPDATE no action;
