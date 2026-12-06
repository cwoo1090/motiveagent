CREATE TABLE "telegram_debates" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"topic_id" bigint NOT NULL,
	"conversation_start" bigint NOT NULL,
	"revision" bigint NOT NULL,
	"selection" text NOT NULL,
	"subject" text NOT NULL,
	"round" integer DEFAULT 0 NOT NULL,
	"draft_revision" bigint,
	"call_id" text,
	"spoken" text[] DEFAULT '{}' NOT NULL,
	"remaining" text[] DEFAULT '{}' NOT NULL,
	"ending" boolean DEFAULT false NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "telegram_debates_workspace_id_user_id_topic_id_conversation_start_pk" PRIMARY KEY("workspace_id","user_id","topic_id","conversation_start")
);
--> statement-breakpoint
ALTER TABLE "telegram_debates" ADD CONSTRAINT "telegram_debates_membership_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;