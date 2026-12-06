CREATE TABLE "telegram_message_anchors" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"topic_id" bigint NOT NULL,
	"conversation_start" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	"session_id" text NOT NULL,
	"chart_id" uuid,
	"finding_id" text,
	"task_id" uuid,
	CONSTRAINT "telegram_message_anchors_workspace_id_user_id_topic_id_message_id_pk" PRIMARY KEY("workspace_id","user_id","topic_id","message_id"),
	CONSTRAINT "telegram_anchors_ids_check" CHECK ("telegram_message_anchors"."topic_id" >= 0 and "telegram_message_anchors"."conversation_start" >= 0 and "telegram_message_anchors"."message_id" > 0)
);
--> statement-breakpoint
CREATE TABLE "telegram_finding_deliveries" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"finding_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"lease_token" uuid,
	"available_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"next_part" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "telegram_finding_deliveries_namespace_workspace_id_user_id_finding_id_pk" PRIMARY KEY("namespace","workspace_id","user_id","finding_id"),
	CONSTRAINT "telegram_finding_state" CHECK ("telegram_finding_deliveries"."status" in ('pending','leased','sending','delivered','suppressed','uncertain') and "telegram_finding_deliveries"."next_part" >= 0)
);
--> statement-breakpoint
ALTER TABLE "scheduled_agent_jobs" ADD COLUMN "telegram_origin_session_id" text;--> statement-breakpoint
ALTER TABLE "scheduled_agent_jobs" ADD COLUMN "telegram_topic_id" bigint;--> statement-breakpoint
ALTER TABLE "scheduled_agent_runs" ADD COLUMN "telegram_report_parts_sent" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_agent_runs" ADD COLUMN "telegram_report_part_in_flight" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "telegram_message_anchors" ADD CONSTRAINT "telegram_message_anchors_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_finding_deliveries" ADD CONSTRAINT "telegram_finding_deliveries_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_finding_deliveries" ADD CONSTRAINT "telegram_finding_enrollment_fk" FOREIGN KEY ("namespace","workspace_id","user_id") REFERENCES "public"."webchat_pilot_enrollments"("namespace","workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "telegram_anchors_session_idx" ON "telegram_message_anchors" USING btree ("session_id","message_id");--> statement-breakpoint
CREATE INDEX "telegram_finding_due" ON "telegram_finding_deliveries" USING btree ("namespace","status","available_at");--> statement-breakpoint
ALTER TABLE "scheduled_agent_jobs" ADD CONSTRAINT "scheduled_jobs_telegram_topic_check" CHECK ("scheduled_agent_jobs"."telegram_topic_id" is null or ("scheduled_agent_jobs"."conversation_channel" = 'telegram' and "scheduled_agent_jobs"."telegram_topic_id" > 0));--> statement-breakpoint
ALTER TABLE "scheduled_agent_runs" ADD CONSTRAINT "scheduled_runs_telegram_parts_check" CHECK ("scheduled_agent_runs"."telegram_report_parts_sent" >= 0);