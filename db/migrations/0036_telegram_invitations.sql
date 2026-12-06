CREATE TABLE "telegram_invitations" (
	"expected_username" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_user_id" text,
	"redeemed_at" timestamp with time zone,
	CONSTRAINT "telegram_invitations_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "telegram_invitations_redeemed_user_id_unique" UNIQUE("redeemed_user_id"),
	CONSTRAINT "telegram_invitation_username" CHECK ("telegram_invitations"."expected_username" ~ '^[a-z0-9_]{1,32}$'),
	CONSTRAINT "telegram_invitation_digest" CHECK ("telegram_invitations"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "telegram_invitation_lifetime" CHECK ("telegram_invitations"."expires_at" > "telegram_invitations"."created_at"),
	CONSTRAINT "telegram_invitation_recipient" CHECK (("telegram_invitations"."redeemed_at" IS NULL) = ("telegram_invitations"."redeemed_user_id" IS NULL) AND ("telegram_invitations"."redeemed_user_id" IS NULL OR "telegram_invitations"."redeemed_user_id" ~ '^[1-9][0-9]{0,15}$'))
);
