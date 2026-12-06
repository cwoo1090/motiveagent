ALTER TABLE "personal_review_runs" ADD COLUMN "research_state" text;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "research_key" text;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "research_basis" text;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "research_available_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "research_lease_token" uuid;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "research_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "research_result" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "personal_research_check_once" ON "personal_review_runs" USING btree ("namespace","workspace_id","user_id","scope_key","research_key") WHERE "personal_review_runs"."research_key" is not null;--> statement-breakpoint
CREATE INDEX "personal_research_due" ON "personal_review_runs" USING btree ("namespace","research_available_at") WHERE "personal_review_runs"."research_state" in ('pending', 'running');