CREATE TABLE "chat_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_session_id" text NOT NULL,
	"origin_message_id" text NOT NULL,
	"origin_text" text NOT NULL,
	"title" text NOT NULL,
	"workspace_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"revision" integer NOT NULL,
	"worker_session_id" text,
	"status" text DEFAULT 'running' NOT NULL,
	"result" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp (3) with time zone,
	CONSTRAINT "chat_tasks_origin_key" UNIQUE("chat_session_id","origin_message_id"),
	CONSTRAINT "chat_tasks_status_check" CHECK ("chat_tasks"."status" in ('running', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "chat_tasks_finished_at_check" CHECK (("chat_tasks"."status" = 'running') = ("chat_tasks"."finished_at" is null))
);
--> statement-breakpoint
ALTER TABLE "chat_tasks" ADD CONSTRAINT "chat_tasks_chat_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("chat_session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_tasks_chat_idx" ON "chat_tasks" USING btree ("workspace_id","chat_session_id","created_at");