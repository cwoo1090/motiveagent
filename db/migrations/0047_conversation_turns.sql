CREATE TABLE IF NOT EXISTS "conversation_turns" (
	"session_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"turn_sequence" integer NOT NULL,
	"transcript" jsonb NOT NULL,
	CONSTRAINT "conversation_turns_session_id_turn_id_pk" PRIMARY KEY("session_id","turn_id"),
	CONSTRAINT "conversation_turns_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "personal_memory_captures" ADD COLUMN IF NOT EXISTS "archive_check_at" timestamp (3) with time zone DEFAULT now();--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memory_capture_archive_due" ON "personal_memory_captures" USING btree ("archive_check_at","ordinal") WHERE "personal_memory_captures"."archive_check_at" is not null and "personal_memory_captures"."research" is null;