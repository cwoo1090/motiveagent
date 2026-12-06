CREATE TABLE "personal_memory_captures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"ordinal" bigserial NOT NULL,
	"session_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"turn_sequence" integer NOT NULL,
	"observed_at" timestamp (3) with time zone NOT NULL,
	"sources" jsonb,
	"disposition" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	CONSTRAINT "memory_capture_origin" UNIQUE("workspace_id","user_id","scope_key","session_id","turn_id")
);
--> statement-breakpoint
CREATE TABLE "personal_memory_watermarks" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"explicit_through" timestamp (3) with time zone,
	"processed_through" timestamp (3) with time zone,
	CONSTRAINT "personal_memory_watermarks_workspace_id_user_id_scope_key_pk" PRIMARY KEY("workspace_id","user_id","scope_key")
);
--> statement-breakpoint
ALTER TABLE "personal_memory_captures" ADD CONSTRAINT "memory_capture_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_memory_watermarks" ADD CONSTRAINT "memory_watermark_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_capture_due" ON "personal_memory_captures" USING btree ("available_at","ordinal") WHERE "personal_memory_captures"."disposition" = 'pending';--> statement-breakpoint
CREATE INDEX "memory_capture_member_pending" ON "personal_memory_captures" USING btree ("workspace_id","user_id","scope_key","observed_at","ordinal") WHERE "personal_memory_captures"."disposition" = 'pending';