CREATE TABLE "telegram_followup_opt_outs" (
	"namespace" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"disabled_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_followup_opt_outs_namespace_workspace_id_user_id_pk" PRIMARY KEY("namespace","workspace_id","user_id"),
	CONSTRAINT "telegram_followup_off_account" CHECK ("telegram_followup_opt_outs"."user_id" ~ '^telegram:[1-9][0-9]{0,15}$')
);
--> statement-breakpoint
ALTER TABLE "telegram_followup_opt_outs" ADD CONSTRAINT "telegram_followup_off_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;