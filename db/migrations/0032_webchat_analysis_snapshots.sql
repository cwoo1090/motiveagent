CREATE TABLE "analysis_files" (
	"chat_session_id" text NOT NULL,
	"sha256" text NOT NULL,
	"content" text NOT NULL,
	CONSTRAINT "analysis_files_chat_session_id_sha256_pk" PRIMARY KEY("chat_session_id","sha256")
);
--> statement-breakpoint
CREATE TABLE "analysis_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_session_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"task_title" text NOT NULL,
	"revision" integer NOT NULL,
	"worker_session_id" text NOT NULL,
	"call_id" text NOT NULL,
	"code" text NOT NULL,
	"files" jsonb NOT NULL,
	"sources" jsonb NOT NULL,
	"output" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analysis_snapshots_run_key" UNIQUE("task_id","revision","worker_session_id","call_id")
);
--> statement-breakpoint
ALTER TABLE "analysis_files" ADD CONSTRAINT "analysis_files_chat_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("chat_session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_snapshots" ADD CONSTRAINT "analysis_snapshots_chat_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("chat_session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_snapshots" ADD CONSTRAINT "analysis_snapshots_task_id_chat_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."chat_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analysis_snapshots_chat_idx" ON "analysis_snapshots" USING btree ("chat_session_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);