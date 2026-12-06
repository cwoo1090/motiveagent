ALTER TABLE "market_watch_alerts" ADD COLUMN "needs_voice" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "market_watches" ADD COLUMN "time_zone" text DEFAULT 'Asia/Seoul' NOT NULL;--> statement-breakpoint
ALTER TABLE "market_watches" ADD COLUMN "alert_context" text;