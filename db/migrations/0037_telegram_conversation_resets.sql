CREATE TABLE "telegram_conversation_resets" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"topic_id" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	CONSTRAINT "telegram_conversation_resets_pk" PRIMARY KEY("workspace_id","user_id","topic_id","message_id"),
	CONSTRAINT "telegram_resets_ids_check" CHECK ("telegram_conversation_resets"."topic_id" >= 0 and "telegram_conversation_resets"."message_id" > 0)
);
--> statement-breakpoint
ALTER TABLE "telegram_conversation_resets" ADD CONSTRAINT "telegram_resets_membership_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;