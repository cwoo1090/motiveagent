CREATE TABLE "dart_feed_checkpoint" (
	"namespace" text PRIMARY KEY NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dart_filings" (
	"namespace" text NOT NULL,
	"receipt_id" text NOT NULL,
	"header" jsonb NOT NULL,
	"published_at" timestamp (3) with time zone NOT NULL,
	"observed_at" timestamp (3) with time zone,
	"document" jsonb,
	"digest" text,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp (3) with time zone NOT NULL,
	"lease_token" uuid,
	"note_cursor" jsonb,
	CONSTRAINT "dart_filings_pk" PRIMARY KEY("namespace","receipt_id")
);
--> statement-breakpoint
CREATE TABLE "filing_memory_scopes" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"enrolled_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "filing_memory_scopes_pk" PRIMARY KEY("namespace","workspace_id","user_id","scope_key"),
	CONSTRAINT "filing_scope_deployment" UNIQUE("workspace_id","user_id","scope_key")
);
--> statement-breakpoint
CREATE TABLE "filing_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace" text NOT NULL,
	"receipt_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"note_id" uuid NOT NULL,
	"note_revision" integer NOT NULL,
	"basis_revision" integer NOT NULL,
	"basis_updated_at" timestamp (3) with time zone NOT NULL,
	"published_at" timestamp (3) with time zone NOT NULL,
	"digest" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp (3) with time zone NOT NULL,
	"lease_token" uuid,
	CONSTRAINT "filing_reviews_origin" UNIQUE("namespace","receipt_id","workspace_id","user_id","scope_key","note_id")
);
--> statement-breakpoint
ALTER TABLE "filing_memory_scopes" ADD CONSTRAINT "filing_scope_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "filing_reviews" ADD CONSTRAINT "filing_review_document_fk" FOREIGN KEY ("namespace","receipt_id") REFERENCES "public"."dart_filings"("namespace","receipt_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "filing_reviews" ADD CONSTRAINT "filing_review_scope_fk" FOREIGN KEY ("namespace","workspace_id","user_id","scope_key") REFERENCES "public"."filing_memory_scopes"("namespace","workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "filing_reviews" ADD CONSTRAINT "filing_reviews_note_fk" FOREIGN KEY ("workspace_id","user_id","scope_key","note_id") REFERENCES "public"."personal_notes"("workspace_id","user_id","scope_key","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dart_filings_due_idx" ON "dart_filings" USING btree ("namespace","available_at","receipt_id") WHERE "dart_filings"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "dart_filings_matching_idx" ON "dart_filings" USING btree ("namespace","published_at","receipt_id") WHERE "dart_filings"."state" = 'matching';--> statement-breakpoint
CREATE INDEX "filing_reviews_note_pending_idx" ON "filing_reviews" USING btree ("namespace","workspace_id","user_id","scope_key","note_id","published_at","receipt_id") WHERE "filing_reviews"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "filing_reviews_due_idx" ON "filing_reviews" USING btree ("namespace","available_at","receipt_id") WHERE "filing_reviews"."state" = 'pending';