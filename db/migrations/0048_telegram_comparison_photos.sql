CREATE TABLE IF NOT EXISTS "telegram_comparison_photos" (
	"image_id" uuid PRIMARY KEY NOT NULL,
	"topic_id" bigint NOT NULL,
	"conversation_start" bigint,
	"reply_message_id" bigint NOT NULL,
	"task_id" uuid,
	"revision" integer,
	"state" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_comparison_photo_route" CHECK ("telegram_comparison_photos"."topic_id">=0 and "telegram_comparison_photos"."reply_message_id">0 and ("telegram_comparison_photos"."task_id" is null)=("telegram_comparison_photos"."revision" is null)),
	CONSTRAINT "telegram_comparison_photos_image_id_comparison_images_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."comparison_images"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "telegram_comparison_photos_task_id_chat_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."chat_tasks"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "telegram_comparison_photos_due" ON "telegram_comparison_photos" USING btree ("available_at") WHERE "telegram_comparison_photos"."state"='pending';
