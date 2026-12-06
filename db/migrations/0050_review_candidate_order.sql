ALTER TABLE "personal_review_runs" DROP CONSTRAINT "personal_review_run_once";--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD COLUMN "candidate_index" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD CONSTRAINT "personal_review_run_once" UNIQUE("namespace","workspace_id","user_id","scope_key","due_at","candidate_index");