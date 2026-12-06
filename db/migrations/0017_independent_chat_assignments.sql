ALTER TABLE "chat_tasks" ADD COLUMN "group_origin_message_id" text;--> statement-breakpoint
ALTER TABLE "chat_tasks" ADD COLUMN "task_key" text DEFAULT 'primary' NOT NULL;