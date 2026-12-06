CREATE TABLE "market_watch_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"watch_id" uuid NOT NULL,
	"event_key" text NOT NULL,
	"text" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"delivery" text NOT NULL,
	"send_at" timestamp (3) with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "market_watch_alert_event" UNIQUE("watch_id","event_key")
);
--> statement-breakpoint
CREATE TABLE "market_watches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"channel" text NOT NULL,
	"topic_id" bigint DEFAULT 0 NOT NULL,
	"anchor_id" text NOT NULL,
	"request_key" text NOT NULL,
	"language" text NOT NULL,
	"mode" text NOT NULL,
	"rule" jsonb NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"armed_at" timestamp (3) with time zone NOT NULL,
	"next_check_at" timestamp (3) with time zone NOT NULL,
	"last_check_at" timestamp (3) with time zone,
	"last_check" text,
	"lease" uuid,
	"lease_until" timestamp (3) with time zone,
	"revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "market_watches_request" UNIQUE("namespace","workspace_id","user_id","request_key"),
	CONSTRAINT "market_watches_channel" CHECK (("market_watches"."channel" = 'web' and "market_watches"."topic_id" = 0) or ("market_watches"."channel" = 'telegram' and "market_watches"."topic_id" >= 0))
);
--> statement-breakpoint
ALTER TABLE "market_watch_alerts" ADD CONSTRAINT "market_watch_alerts_watch_id_market_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."market_watches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_watches" ADD CONSTRAINT "market_watches_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_watches" ADD CONSTRAINT "market_watches_owner_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "market_watch_alert_pending" ON "market_watch_alerts" USING btree ("send_at") WHERE "market_watch_alerts"."delivery" = 'pending';--> statement-breakpoint
CREATE INDEX "market_watches_due" ON "market_watches" USING btree ("namespace","next_check_at") WHERE "market_watches"."status" = 'active';--> statement-breakpoint
CREATE INDEX "market_watches_owner" ON "market_watches" USING btree ("namespace","workspace_id","user_id","session_id");