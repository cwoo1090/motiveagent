CREATE TABLE "personal_transcript_reviews" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"through_ordinal" bigint DEFAULT 0 NOT NULL,
	"available_at" timestamp (3) with time zone NOT NULL,
	"lease_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "transcript_review_pk" PRIMARY KEY("workspace_id","user_id","scope_key","session_id")
);
--> statement-breakpoint
ALTER TABLE "personal_memory_captures" ADD COLUMN "first_user_observed_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "personal_memory_captures" ADD COLUMN "transcript_restricted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_transcript_reviews" ADD CONSTRAINT "personal_transcript_reviews_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_transcript_reviews" ADD CONSTRAINT "transcript_review_scope_fk" FOREIGN KEY ("workspace_id","user_id","scope_key") REFERENCES "public"."personal_dream_scopes"("workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_capture_transcript_window" ON "personal_memory_captures" USING btree ("workspace_id","user_id","scope_key","session_id","ordinal") WHERE "personal_memory_captures"."research" is null and not "personal_memory_captures"."transcript_restricted" and "personal_memory_captures"."attempts" > 0 and "personal_memory_captures"."disposition" in ('applied', 'skipped');
--> statement-breakpoint
UPDATE "personal_memory_captures" c
SET "first_user_observed_at" = (
      SELECT min((source->>'observedAt')::timestamptz)
      FROM jsonb_array_elements(c.sources) source WHERE source->>'kind' = 'user_message'
    ),
    "transcript_restricted" = EXISTS (
      SELECT 1 FROM jsonb_array_elements(c.sources) source WHERE source ? 'findingReply'
    )
WHERE c.sources IS NOT NULL;
--> statement-breakpoint
UPDATE "personal_memory_captures" c
SET "transcript_restricted" = true
WHERE EXISTS (
  SELECT 1 FROM "webchat_delivered_turns" d
  WHERE (d.workspace_id, d.user_id, d.scope_key, d.session_id, d.turn_id)
      = (c.workspace_id, c.user_id, c.scope_key, c.session_id, c.turn_id)
    AND cardinality(d.related_note_ids) > 0
);
