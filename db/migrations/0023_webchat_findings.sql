CREATE TABLE "webchat_delivered_turns" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"origin_message_ids" text[] NOT NULL,
	"related_note_ids" uuid[] NOT NULL,
	"question" text NOT NULL,
	"answers" jsonb NOT NULL,
	"delivered_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "webchat_delivered_turns_pk" PRIMARY KEY("namespace","workspace_id","user_id","scope_key","session_id","turn_id")
);
--> statement-breakpoint
CREATE TABLE "webchat_findings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"note_id" uuid NOT NULL,
	"note_revision" integer NOT NULL,
	"receipt_id" text NOT NULL,
	"material_key" text NOT NULL,
	"compared_to_id" text NOT NULL,
	"comparison_fingerprint" text NOT NULL,
	"origin_message_id" text NOT NULL,
	"origin_text" text NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"source_label" text NOT NULL,
	"sources" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "webchat_finding_once_per_receipt" UNIQUE("namespace","workspace_id","user_id","scope_key","receipt_id"),
	CONSTRAINT "webchat_finding_once_per_material" UNIQUE("namespace","workspace_id","user_id","scope_key","material_key")
);
--> statement-breakpoint
ALTER TABLE "personal_notes" ADD COLUMN "question_origin" jsonb;--> statement-breakpoint
ALTER TABLE "filing_reviews" ADD COLUMN "contact_outcome" text;--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD CONSTRAINT "webchat_delivered_turns_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD CONSTRAINT "webchat_delivery_scope_fk" FOREIGN KEY ("namespace","workspace_id","user_id","scope_key") REFERENCES "public"."filing_memory_scopes"("namespace","workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_findings" ADD CONSTRAINT "webchat_findings_id_filing_reviews_id_fk" FOREIGN KEY ("id") REFERENCES "public"."filing_reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_findings" ADD CONSTRAINT "webchat_findings_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_findings" ADD CONSTRAINT "webchat_finding_scope_fk" FOREIGN KEY ("namespace","workspace_id","user_id","scope_key") REFERENCES "public"."filing_memory_scopes"("namespace","workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webchat_delivered_session_idx" ON "webchat_delivered_turns" USING btree ("namespace","workspace_id","user_id","scope_key","session_id","delivered_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "webchat_delivered_notes_idx" ON "webchat_delivered_turns" USING gin ("related_note_ids");--> statement-breakpoint
CREATE INDEX "webchat_findings_thread_idx" ON "webchat_findings" USING btree ("namespace","workspace_id","user_id","session_id","created_at","id");