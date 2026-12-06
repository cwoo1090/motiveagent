CREATE TABLE "personal_review_runs" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reason" text NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"reviewed_at" timestamp (3) with time zone NOT NULL,
	"decision" jsonb NOT NULL,
	"evidence_refs" jsonb NOT NULL,
	CONSTRAINT "personal_review_run_once" UNIQUE("namespace","workspace_id","user_id","scope_key","due_at")
);
--> statement-breakpoint
CREATE TABLE "personal_review_scopes" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"last_activity_at" timestamp (3) with time zone NOT NULL,
	"last_reviewed_at" timestamp (3) with time zone,
	"due_at" timestamp (3) with time zone NOT NULL,
	"available_at" timestamp (3) with time zone NOT NULL,
	"reason" text NOT NULL,
	"lease_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "personal_review_scope_pk" PRIMARY KEY("namespace","workspace_id","user_id","scope_key"),
	CONSTRAINT "personal_review_scope_deployment" UNIQUE("workspace_id","user_id","scope_key")
);
--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" DROP CONSTRAINT "webchat_delivery_scope_fk";
--> statement-breakpoint
ALTER TABLE "personal_review_runs" ADD CONSTRAINT "personal_review_run_scope_fk" FOREIGN KEY ("namespace","workspace_id","user_id","scope_key") REFERENCES "public"."personal_review_scopes"("namespace","workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_review_scopes" ADD CONSTRAINT "personal_review_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personal_review_due" ON "personal_review_scopes" USING btree ("namespace","available_at","last_activity_at");--> statement-breakpoint
ALTER TABLE "webchat_delivered_turns" ADD CONSTRAINT "webchat_delivery_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Bootstrap existing active owners from their confirmed WebChat history.
-- Retain only scheduling metadata; the worker reads current evidence at review time.
INSERT INTO personal_review_scopes (
  namespace, workspace_id, user_id, scope_key, last_activity_at, due_at, available_at, reason
)
SELECT d.namespace, d.workspace_id, d.user_id, d.scope_key, max(d.delivered_at),
  max(d.delivered_at) + interval '30 minutes', max(d.delivered_at) + interval '30 minutes', 'quiet'
FROM webchat_delivered_turns d
JOIN agent_sessions s ON s.session_id = d.session_id AND s.workspace_id = d.workspace_id AND s.created_by_user_id = d.user_id
JOIN chats c ON c.session_id = s.session_id AND c.workspace_id = s.workspace_id AND c.channel = 'channel:eve'
WHERE d.delivered_at >= now() - interval '30 days'
GROUP BY d.namespace, d.workspace_id, d.user_id, d.scope_key
HAVING bool_or(d.question <> '' AND jsonb_array_length(d.answers) > 0)
ON CONFLICT DO NOTHING;
