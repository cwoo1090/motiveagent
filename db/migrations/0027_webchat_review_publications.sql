CREATE TABLE "webchat_pilot_enrollments" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"enrolled_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "webchat_pilot_enrollments_namespace_workspace_id_user_id_pk" PRIMARY KEY("namespace","workspace_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "webchat_review_publications" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"origin_turn_id" text NOT NULL,
	"origin_message_id" text NOT NULL,
	"origin_text" text NOT NULL,
	"text" text NOT NULL,
	"source_url" text NOT NULL,
	"source_label" text NOT NULL,
	"material_key" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "webchat_review_material_once" UNIQUE("namespace","workspace_id","user_id","scope_key","material_key")
);
--> statement-breakpoint
ALTER TABLE "webchat_pilot_enrollments" ADD CONSTRAINT "webchat_pilot_enrollment_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_review_publications" ADD CONSTRAINT "webchat_review_publications_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_review_publications" ADD CONSTRAINT "webchat_review_publication_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webchat_review_publications" ADD CONSTRAINT "webchat_review_publication_chat_fk" FOREIGN KEY ("session_id") REFERENCES "public"."chats"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webchat_review_publication_thread" ON "webchat_review_publications" USING btree ("namespace","workspace_id","user_id","session_id","created_at","id");
