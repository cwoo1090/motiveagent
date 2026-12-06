CREATE TABLE "telegram_task_deliveries" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"chat_id" text NOT NULL,
	"topic_id" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	"conversation_start" bigint,
	"acknowledgement" text NOT NULL,
	"dispatch" jsonb NOT NULL,
	"phase" text DEFAULT 'ack' NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"claim_id" uuid,
	"parts" text[],
	"ack_message_ids" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"result_message_ids" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_task_destination_check" CHECK ("telegram_task_deliveries"."chat_id" ~ '^[1-9][0-9]{0,15}$' AND "telegram_task_deliveries"."topic_id" >= 0 AND "telegram_task_deliveries"."message_id" > 0 AND ("telegram_task_deliveries"."conversation_start" IS NULL OR ("telegram_task_deliveries"."conversation_start" > 0 AND "telegram_task_deliveries"."conversation_start" < "telegram_task_deliveries"."message_id"))),
	CONSTRAINT "telegram_task_phase_check" CHECK ("telegram_task_deliveries"."phase" IN ('ack','result') AND ("telegram_task_deliveries"."phase" = 'ack' OR cardinality("telegram_task_deliveries"."ack_message_ids") > 0) AND ("telegram_task_deliveries"."state" <> 'confirmed' OR ("telegram_task_deliveries"."phase" = 'result' AND cardinality("telegram_task_deliveries"."result_message_ids") > 0))),
	CONSTRAINT "telegram_task_delivery_claim_check" CHECK ("telegram_task_deliveries"."state" IN ('pending','sending','confirmed','uncertain','suppressed') AND ("telegram_task_deliveries"."state" = 'sending') = ("telegram_task_deliveries"."claim_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "telegram_task_deliveries" ADD CONSTRAINT "telegram_task_deliveries_task_id_chat_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."chat_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "telegram_task_delivery_due" ON "telegram_task_deliveries" USING btree ("available_at","task_id") WHERE "telegram_task_deliveries"."state" = 'pending';