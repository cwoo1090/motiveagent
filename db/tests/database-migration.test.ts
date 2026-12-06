import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";

const databases: PGlite[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

describe("database migrations", () => {
  it("creates a validated schema and keeps adoption migrations idempotent", async () => {
    const database = createDatabase();

    await applyMigration(database, "0000_fluffy_the_spike.sql");
    await applyMigration(database, "0001_better-auth.sql");
    await applyMigration(database, "0002_heavy_celestials.sql");
    await applyMigration(database, "0003_unusual_fabian_cortez.sql");
    await applyMigration(database, "0004_kind_manta.sql");
    await applyMigration(database, "0005_brave_kang.sql");
    await applyMigration(database, "0006_illegal_tattoo.sql");
    await applyMigration(database, "0007_known_fenris.sql");
    await applyMigration(database, "0000_fluffy_the_spike.sql");
    await applyMigration(database, "0001_better-auth.sql");

    await database.exec(`
      INSERT INTO workspaces VALUES ('workspace-1', '2026-01-01');
      INSERT INTO vault_items VALUES (
        'contact-1',
        'workspace-1',
        'contact',
        'Checkout',
        '',
        '2026-01-01',
        '2026-01-01'
      );
    `);
    await applyMigration(database, "0008_black_sandman.sql");
    await applyMigration(database, "0009_cold_power_man.sql");
    await applyMigration(database, "0010_rapid_cerise.sql");
    await applyMigration(database, "0011_faulty_unicorn.sql");
    await applyMigration(database, "0012_harsh_domino.sql");
    await applyMigration(database, "0013_last_christian_walker.sql");
    await applyMigration(database, "0014_chief_tigra.sql");

    const tables = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'workspaces',
           'workstreams',
           'workspace_memberships',
           'vault_items',
           'settings',
           'user_profiles',
           'agent_sessions',
           'browser_image_artifacts',
           'browser_sessions',
           'browser_traces',
           'browser_trace_domains',
           'browser_trace_events',
           'chats',
           'scheduled_agent_jobs',
           'scheduled_agent_runs',
           'encrypted_secrets',
           'user',
           'session',
           'account',
           'verification'
         )`
    );
    const pendingConstraints = await pendingConstraintCount(database);

    expect(tables.rows[0]?.count).toBe(20);
    expect(pendingConstraints).toBe(0);
    await expect(
      database.query("SELECT id FROM vault_items WHERE id = 'contact-1'")
    ).resolves.toMatchObject({
      rows: [{ id: "contact-1" }],
    });
  }, 15_000);

  it("reconciles the pre-merge reply-anchor migration", async () => {
    const database = createDatabase();
    await database.exec(`
      CREATE TABLE chats (session_id text PRIMARY KEY);
      CREATE TABLE scheduled_agent_jobs (
        id text PRIMARY KEY,
        reply_anchor_message_id text
      );
    `);

    await applyMigration(database, "0012_harsh_domino.sql");

    const columns = await database.query<{ columnName: string }>(`
      SELECT column_name AS "columnName"
      FROM information_schema.columns
      WHERE (table_name = 'chats' AND column_name = 'channel')
         OR (table_name = 'scheduled_agent_jobs' AND column_name = 'reply_anchor_message_id')
      ORDER BY column_name
    `);

    expect(columns.rows).toEqual([
      { columnName: "channel" },
      { columnName: "reply_anchor_message_id" },
    ]);
  });

  it.each([
    [
      1796041739851,
      "4be13a74b3f961a1d86bdb9cf28c9900cc4b9a9a07e84563c6bd8332ae58e3f1",
    ],
    [
      1796106293138,
      "fece881d911d2e7f361f3652cb0693af08d46b35b1eee21d783b5a8e886c0725",
    ],
  ])(
    "preserves a chart recorded by the earlier migration %s",
    async (when, hash) => {
      const database = createDatabase();
      await database.exec(`
      CREATE SCHEMA drizzle;
      CREATE TABLE drizzle.__drizzle_migrations (created_at bigint, hash text);
      CREATE TABLE workspace_memberships (workspace_id text, user_id text, PRIMARY KEY (workspace_id, user_id));
      CREATE TABLE chat_tasks (id text PRIMARY KEY);
      INSERT INTO workspace_memberships VALUES ('w', 'u');
    `);
      await applyMigration(database, "0028_private_price_charts.sql");
      await database.exec(`
      INSERT INTO price_charts (workspace_id, created_by_user_id, snapshot) VALUES ('w', 'u', '{"symbol":"NET"}');
      INSERT INTO chat_tasks SELECT 'task', id FROM price_charts;
    `);
      await database.query(
        "INSERT INTO drizzle.__drizzle_migrations VALUES ($1, $2)",
        [when, hash]
      );
      await applyMigration(database, "0028_private_price_charts.sql");
      const charts = await database.query(`
      SELECT price_charts.snapshot->>'symbol' AS symbol
      FROM chat_tasks JOIN price_charts ON chat_tasks.chart_id = price_charts.id
      WHERE chat_tasks.id = 'task'
    `);
      expect(charts.rows).toEqual([{ symbol: "NET" }]);
    },
    15_000
  );

  it.each(["fresh", "python", "chart"] as const)(
    "migrates the %s database through both pilot branches and preserves its rows",
    async (branch) => {
      const database = createDatabase();
      const config = { migrationsFolder: "db/migrations" };
      const migrations = readMigrationFiles(config);
      if (branch !== "fresh") {
        // Both histories share 0000..0031. Their different 0032 entries have
        // the exact bytes and timestamps retained at indexes 32 and 33 today.
        const pilotIndex = branch === "python" ? 32 : 33;
        const history = migrations.filter(
          (_, index) => index < 32 || index === pilotIndex
        );
        await database.exec(`
          CREATE SCHEMA drizzle;
          CREATE TABLE drizzle.__drizzle_migrations (
            id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
          )`);
        /* oxlint-disable eslint/no-await-in-loop -- Historical SQL must run in ledger order. */
        for (const migration of history) {
          await database.exec(migration.sql.join("\n"));
          await database.query(
            "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)",
            [migration.hash, migration.folderMillis]
          );
        }
        /* oxlint-enable eslint/no-await-in-loop */
        await database.exec(`
          INSERT INTO workspaces (id) VALUES ('w');
          INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ('w', 'u', 'owner');
          INSERT INTO agent_sessions (session_id, workspace_id, created_by_user_id) VALUES ('s', 'w', 'u');`);
        if (branch === "python") {
          await database.exec(
            "INSERT INTO analysis_files (chat_session_id, sha256, content) VALUES ('s', 'file', 'retained')"
          );
        } else {
          await database.exec(`
            INSERT INTO chats (session_id, workspace_id, title) VALUES ('s', 'w', 'previous session');
            INSERT INTO price_charts (workspace_id, created_by_user_id, snapshot) VALUES ('w', 'u', '{}');
            INSERT INTO webchat_chart_publications (
              id, namespace, workspace_id, user_id, scope_key, session_id, origin_turn_id,
              origin_message_id, origin_text, original_chart_id, chart_id, text, observation, material_key, created_at
            )
            SELECT gen_random_uuid(), 'ns', 'w', 'u', 'scope', 's', 'turn', 'message',
                   'question', id, id, 'retained', '{}', 'material', now() FROM price_charts;`);
        }
      }

      const client = drizzle(database);
      await migrate(client, config);
      await migrate(client, config);
      const tables = await database.query(`
        SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'
          AND table_name IN ('analysis_snapshots', 'analysis_files', 'chart_close_watches',
                             'webchat_chart_publications') ORDER BY table_name`);
      expect(tables.rows).toEqual([
        { table_name: "analysis_files" },
        { table_name: "analysis_snapshots" },
        { table_name: "chart_close_watches" },
        { table_name: "webchat_chart_publications" },
      ]);
      await expect(
        database.query(
          "INSERT INTO analysis_files VALUES ('missing', 'hash', 'blocked')"
        )
      ).rejects.toThrow(/foreign key constraint/);
      const retained = await database.query(
        "SELECT content AS value FROM analysis_files UNION ALL SELECT text AS value FROM webchat_chart_publications"
      );
      expect(retained.rows).toEqual(
        branch === "fresh" ? [] : [{ value: "retained" }]
      );
    },
    15_000
  );

  it("preserves legacy rows while enforcing constraints for new writes", async () => {
    const database = createDatabase();
    await database.exec(legacyRuntimeSchema);
    await database.exec(`
      INSERT INTO vault_items
      VALUES (
        'legacy-item',
        'orphan-workspace',
        'legacy-kind',
        'Legacy',
        '',
        '2026-01-01',
        '2026-01-01'
      );
      INSERT INTO chats (
        session_id,
        workspace_id,
        title,
        created_at,
        updated_at
      ) VALUES (
        'legacy-chat',
        'orphan-workspace',
        'Legacy',
        '2026-01-01',
        '2026-01-01'
      );
      `);

    await applyMigration(database, "0000_fluffy_the_spike.sql");
    await applyMigration(database, "0002_heavy_celestials.sql");

    const vault = await database.query<{ id: string; kind: string }>(
      "SELECT id, kind FROM vault_items WHERE id = 'legacy-item'"
    );
    const chat = await database.query<{
      costUsd: number | null;
      inputTokens: number;
      outputTokens: number;
    }>(`SELECT
      cost_usd AS "costUsd",
      input_tokens AS "inputTokens",
      output_tokens AS "outputTokens"
    FROM chats
    WHERE session_id = 'legacy-chat'`);

    expect(vault.rows).toEqual([{ id: "legacy-item", kind: "legacy-kind" }]);
    expect(chat.rows).toEqual([
      { costUsd: null, inputTokens: 0, outputTokens: 0 },
    ]);
    expect(await pendingConstraintCount(database)).toBe(14);
    await expect(
      database.exec(`
        INSERT INTO vault_items
        VALUES (
          'new-invalid',
          'orphan-workspace',
          'legacy-kind',
          'Invalid',
          '',
          '2026-01-01',
          '2026-01-01'
        )
        `)
    ).rejects.toThrow(/constraint/);
  }, 15_000);

  it("adopts existing Better Auth tables without changing their rows", async () => {
    const database = createDatabase();
    await database.exec(legacyAuthSchema);
    await database.exec(`
      INSERT INTO "user" (
        id,
        name,
        email,
        "emailVerified",
        "createdAt",
        "updatedAt"
      ) VALUES (
        'auth-user',
        'Auth User',
        'auth@example.com',
        false,
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
      );
      INSERT INTO "account" (
        id,
        issuer,
        "accountId",
        "providerId",
        "userId",
        "createdAt",
        "updatedAt"
      ) VALUES (
        'auth-account',
        'credential',
        'auth-user',
        'credential',
        'auth-user',
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
      );
      INSERT INTO "session" (
        id,
        "expiresAt",
        token,
        "createdAt",
        "updatedAt",
        "userId"
      ) VALUES (
        'auth-session',
        '2027-01-01T00:00:00Z',
        'auth-token',
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z',
        'auth-user'
      );
      INSERT INTO "verification" (
        id,
        identifier,
        value,
        "expiresAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        'auth-verification',
        '+12125550123',
        'hashed-code',
        '2027-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
      );
    `);

    await applyMigration(database, "0001_better-auth.sql");
    await applyMigration(database, "0001_better-auth.sql");
    await database.exec(`
      UPDATE "user"
      SET "phoneNumber" = '+12125550123', "phoneNumberVerified" = true
      WHERE id = 'auth-user'
    `);

    const rows = await database.query<{
      accountId: string;
      sessionId: string;
      userId: string;
      verificationId: string;
    }>(`
      SELECT
        "account".id AS "accountId",
        "session".id AS "sessionId",
        "user".id AS "userId",
        "verification".id AS "verificationId"
      FROM "user"
      JOIN "account" ON "account"."userId" = "user".id
      JOIN "session" ON "session"."userId" = "user".id
      JOIN "verification" ON "verification".identifier = "user"."phoneNumber"
    `);

    expect(rows.rows).toEqual([
      {
        accountId: "auth-account",
        sessionId: "auth-session",
        userId: "auth-user",
        verificationId: "auth-verification",
      },
    ]);
    await expect(
      database.exec(`
        INSERT INTO "session" (
          id,
          "expiresAt",
          token,
          "createdAt",
          "updatedAt",
          "userId"
        ) VALUES (
          'orphan-session',
          now(),
          'orphan-token',
          now(),
          now(),
          'missing-user'
        )
      `)
    ).rejects.toThrow(/foreign key constraint/);
  }, 15_000);
});

function createDatabase() {
  const database = new PGlite();
  databases.push(database);
  return database;
}

async function applyMigration(database: PGlite, name: string) {
  const migration = await readFile(
    new URL(`../migrations/${name}`, import.meta.url),
    "utf8"
  );
  /* oxlint-disable eslint/no-await-in-loop -- SQL migration statements must execute in file order. */
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim()) await database.exec(statement);
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

async function pendingConstraintCount(database: PGlite) {
  const result = await database.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM pg_constraint
     WHERE NOT convalidated
       AND connamespace = 'public'::regnamespace`
  );
  return result.rows[0]?.count;
}

const legacyRuntimeSchema = `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  CREATE TABLE workspace_memberships (
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE vault_items (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    account TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE settings (
    workspace_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (workspace_id, key)
  );
  CREATE TABLE agent_sessions (
    session_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    created_by_user_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE browser_sessions (
    session_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    created_by_user_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE chats (
    session_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE encrypted_secrets (
    workspace_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    id TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, namespace, id)
  );
`;

const legacyAuthSchema = `
  CREATE TABLE "user" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    "emailVerified" BOOLEAN DEFAULT false NOT NULL,
    image TEXT,
    "createdAt" TIMESTAMPTZ DEFAULT now() NOT NULL,
    "updatedAt" TIMESTAMPTZ DEFAULT now() NOT NULL
  );
  CREATE TABLE "account" (
    id TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMPTZ,
    "refreshTokenExpiresAt" TIMESTAMPTZ,
    scope TEXT,
    password TEXT,
    "createdAt" TIMESTAMPTZ DEFAULT now() NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL
  );
  CREATE UNIQUE INDEX "account_issuer_accountId_uidx"
    ON "account" (issuer, "accountId");
  CREATE INDEX "account_userId_idx" ON "account" ("userId");
  CREATE TABLE "session" (
    id TEXT PRIMARY KEY,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    token TEXT NOT NULL UNIQUE,
    "createdAt" TIMESTAMPTZ DEFAULT now() NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
  );
  CREATE INDEX "session_userId_idx" ON "session" ("userId");
  CREATE TABLE "verification" (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ DEFAULT now() NOT NULL,
    "updatedAt" TIMESTAMPTZ DEFAULT now() NOT NULL
  );
  CREATE INDEX "verification_identifier_idx"
    ON "verification" (identifier);
`;
