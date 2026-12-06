CREATE TABLE "personal_profile_receipts" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"source_fingerprint" text NOT NULL,
	"statement_fingerprint" text NOT NULL,
	"note_id" uuid NOT NULL,
	"observed_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "profile_receipt_pk" PRIMARY KEY("workspace_id","user_id","scope_key","source_fingerprint")
);
--> statement-breakpoint
ALTER TABLE "personal_transcript_reviews" ADD COLUMN "profile_through_ordinal" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_profile_receipts" ADD CONSTRAINT "profile_receipt_note_fk" FOREIGN KEY ("workspace_id","user_id","scope_key","note_id") REFERENCES "public"."personal_notes"("workspace_id","user_id","scope_key","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "profile_receipt_note_time" ON "personal_profile_receipts" USING btree ("workspace_id","user_id","scope_key","note_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "profile_receipt_statement" ON "personal_profile_receipts" USING btree ("workspace_id","user_id","scope_key","statement_fingerprint");