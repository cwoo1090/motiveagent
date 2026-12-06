CREATE TABLE "personal_reviewed_turns" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"session_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"outcome" text DEFAULT 'reviewed' NOT NULL,
	"reviewed_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "personal_reviewed_turn_pk" PRIMARY KEY("namespace","workspace_id","user_id","scope_key","session_id","turn_id")
);
--> statement-breakpoint
ALTER TABLE "personal_reviewed_turns" ADD CONSTRAINT "personal_reviewed_turns_session_id_agent_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_reviewed_turns" ADD CONSTRAINT "personal_reviewed_turn_scope_fk" FOREIGN KEY ("namespace","workspace_id","user_id","scope_key") REFERENCES "public"."personal_review_scopes"("namespace","workspace_id","user_id","scope_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personal_review_discovery_order" ON "webchat_delivered_turns" USING btree ("namespace","workspace_id","user_id","scope_key","delivered_at","session_id","turn_id");
--> statement-breakpoint
-- Earlier versions recorded some or all of their input receipts with each
-- decision. Carry forward only identities that those records attest to.
INSERT INTO personal_reviewed_turns (namespace, workspace_id, user_id, scope_key, session_id, turn_id, reviewed_at)
SELECT r.namespace, r.workspace_id, r.user_id, r.scope_key, t.session_id, t.turn_id, max(r.reviewed_at)
FROM personal_review_runs r
CROSS JOIN LATERAL jsonb_array_elements(r.evidence_refs->'turns') ref
JOIN webchat_delivered_turns t ON (t.namespace, t.workspace_id, t.user_id, t.scope_key, t.session_id, t.turn_id) =
  (r.namespace, r.workspace_id, r.user_id, r.scope_key, ref->>'sessionId', ref->>'turnId')
GROUP BY r.namespace, r.workspace_id, r.user_id, r.scope_key, t.session_id, t.turn_id
ON CONFLICT DO NOTHING;
