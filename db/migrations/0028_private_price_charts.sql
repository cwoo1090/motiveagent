DO $migration$
BEGIN
  -- These two earlier chart branches already applied the same schema.
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM drizzle.__drizzle_migrations
      WHERE (created_at, hash) IN (
        (1796041739851, '4be13a74b3f961a1d86bdb9cf28c9900cc4b9a9a07e84563c6bd8332ae58e3f1'),
        (1796106293138, 'fece881d911d2e7f361f3652cb0693af08d46b35b1eee21d783b5a8e886c0725')
      )
    ) THEN
      RETURN;
    END IF;
  END IF;

  CREATE TABLE "price_charts" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "workspace_id" text NOT NULL,
    "created_by_user_id" text NOT NULL,
    "snapshot" jsonb NOT NULL,
    "created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
  );
  ALTER TABLE "chat_tasks" ADD COLUMN "chart_id" uuid;
  ALTER TABLE "price_charts" ADD CONSTRAINT "price_charts_membership_fkey" FOREIGN KEY ("workspace_id","created_by_user_id") REFERENCES "public"."workspace_memberships"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "price_charts_owner_idx" ON "price_charts" USING btree ("workspace_id","created_by_user_id");
  ALTER TABLE "chat_tasks" ADD CONSTRAINT "chat_tasks_chart_id_price_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."price_charts"("id") ON DELETE set null ON UPDATE no action;
END;
$migration$;
