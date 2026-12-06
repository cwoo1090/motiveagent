CREATE TABLE "personal_dream_insights" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"revision" integer NOT NULL,
	"premise_ids" uuid[] NOT NULL,
	"evidence_fingerprint" text NOT NULL,
	"dismissed" boolean DEFAULT false NOT NULL,
	"content" jsonb,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "personal_dream_insight_pk" PRIMARY KEY("workspace_id","user_id","scope_key","id")
);
--> statement-breakpoint
CREATE TABLE "personal_dream_scopes" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"namespace" text NOT NULL,
	"last_activity_at" timestamp (3) with time zone NOT NULL,
	"available_at" timestamp (3) with time zone NOT NULL,
	"lease_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "personal_dream_scope_pk" PRIMARY KEY("workspace_id","user_id","scope_key")
);
--> statement-breakpoint
ALTER TABLE "personal_notes" ADD COLUMN "dreamed_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_notes" ADD COLUMN "dream_retry_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "personal_dream_insights" ADD CONSTRAINT "personal_dream_insight_scope_fk" FOREIGN KEY ("workspace_id","user_id","scope_key") REFERENCES "public"."personal_dream_scopes"("workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_dream_scopes" ADD CONSTRAINT "personal_dream_scope_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "personal_dream_insight_basis" ON "personal_dream_insights" USING btree ("workspace_id","user_id","scope_key","premise_ids") WHERE "personal_dream_insights"."dismissed" = false;--> statement-breakpoint
CREATE INDEX "personal_dream_insight_parents" ON "personal_dream_insights" USING gin ("premise_ids");--> statement-breakpoint
CREATE INDEX "personal_dream_insight_recent" ON "personal_dream_insights" USING btree ("workspace_id","user_id","scope_key","updated_at" DESC NULLS LAST) WHERE "personal_dream_insights"."content" is not null;--> statement-breakpoint
CREATE INDEX "personal_dream_due" ON "personal_dream_scopes" USING btree ("namespace","available_at","last_activity_at");--> statement-breakpoint
CREATE INDEX "personal_notes_dirty_for_dream" ON "personal_notes" USING btree ("workspace_id","user_id","scope_key","updated_at","id") WHERE "personal_notes"."content" is not null and "personal_notes"."dreamed_revision" < "personal_notes"."revision";