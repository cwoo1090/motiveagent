CREATE TABLE "chart_close_watches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"chart_id" uuid NOT NULL,
	"period" integer NOT NULL,
	"user_excerpt" text NOT NULL,
	"answer_excerpt" text NOT NULL,
	"available_at" timestamp (3) with time zone NOT NULL,
	"lease_token" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision" jsonb,
	"observation" jsonb,
	CONSTRAINT "chart_close_watch_origin" UNIQUE("namespace","workspace_id","user_id","scope_key","session_id","turn_id","period")
);
--> statement-breakpoint
CREATE TABLE "webchat_chart_publications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"origin_turn_id" text NOT NULL,
	"origin_message_id" text NOT NULL,
	"origin_text" text NOT NULL,
	"original_chart_id" uuid NOT NULL,
	"chart_id" uuid NOT NULL,
	"text" text NOT NULL,
	"observation" jsonb NOT NULL,
	"material_key" text NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "webchat_chart_material_once" UNIQUE("namespace","workspace_id","user_id","scope_key","material_key")
);
--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD COLUMN "chart_id" uuid;--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD COLUMN "chart_source_turn_id" text;--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD COLUMN "chart_check_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD COLUMN "chart_check_token" uuid;--> statement-breakpoint
ALTER TABLE "chart_close_watches" ADD CONSTRAINT "chart_close_watches_chart_id_price_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."price_charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_close_watches" ADD CONSTRAINT "chart_close_watch_receipt_fk" FOREIGN KEY ("namespace","workspace_id","user_id","scope_key","session_id","turn_id") REFERENCES "public"."webchat_delivered_turns"("namespace","workspace_id","user_id","scope_key","session_id","turn_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_close_watches" ADD CONSTRAINT "chart_close_watch_enrollment_fk" FOREIGN KEY ("namespace","workspace_id","user_id") REFERENCES "public"."webchat_pilot_enrollments"("namespace","workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_chart_publications" ADD CONSTRAINT "webchat_chart_publications_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_chart_publications" ADD CONSTRAINT "webchat_chart_publications_original_chart_id_price_charts_id_fk" FOREIGN KEY ("original_chart_id") REFERENCES "public"."price_charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_chart_publications" ADD CONSTRAINT "webchat_chart_publications_chart_id_price_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."price_charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_chart_publications" ADD CONSTRAINT "webchat_chart_publication_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_chart_publications" ADD CONSTRAINT "webchat_chart_publication_chat_fk" FOREIGN KEY ("session_id") REFERENCES "public"."chats"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chart_close_watch_due" ON "chart_close_watches" USING btree ("namespace","available_at") WHERE "chart_close_watches"."status" in ('pending','running');--> statement-breakpoint
CREATE INDEX "webchat_chart_publication_thread" ON "webchat_chart_publications" USING btree ("namespace","workspace_id","user_id","session_id","created_at","id");--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD CONSTRAINT "webchat_delivered_turns_chart_id_price_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."price_charts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webchat_delivered_chart_check" ON "webchat_delivered_turns" USING btree ("namespace","user_id","chart_check_at") WHERE "webchat_delivered_turns"."chart_check_at" is not null;