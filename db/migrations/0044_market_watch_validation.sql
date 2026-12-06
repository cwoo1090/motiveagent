DROP INDEX "market_watches_due";--> statement-breakpoint
ALTER TABLE "market_watches" ADD COLUMN "validation_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "market_watches" ADD COLUMN "validation_error" text;--> statement-breakpoint
CREATE INDEX "market_watches_due" ON "market_watches" USING btree ("namespace","next_check_at") WHERE "market_watches"."status" IN ('active', 'validating');