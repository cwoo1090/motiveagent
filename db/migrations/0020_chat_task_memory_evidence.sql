ALTER TABLE "chat_tasks" ADD COLUMN "memory_handoff" jsonb;--> statement-breakpoint
ALTER TABLE "personal_memory_captures" ADD COLUMN "research" jsonb;--> statement-breakpoint
CREATE INDEX "chat_tasks_pending_memory_idx" ON "chat_tasks" USING btree ("finished_at","id") WHERE "chat_tasks"."status" = 'completed' and "chat_tasks"."memory_handoff" is not null;