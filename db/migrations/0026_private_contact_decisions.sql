ALTER TABLE "personal_review_runs" ADD COLUMN "research_finished_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "contact_state" text;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "contact_available_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "contact_lease_token" uuid;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "contact_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "contact_decided_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "contact_decision" jsonb;--> statement-breakpoint
CREATE INDEX "personal_review_contact_due" ON "personal_review_runs" USING btree ("namespace","contact_available_at") WHERE "personal_review_runs"."contact_state" in ('pending', 'running');