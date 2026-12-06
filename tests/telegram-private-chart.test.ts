import { eq } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  readWorkspacePriceChart,
  saveWorkspacePriceChart,
} from "@db/services/price-charts";
import {
  issueTelegramInvitation,
  redeemTelegramInvitation,
  isInvitedTelegramUser,
} from "@db/services/telegram-invitations";
import { ensureScope } from "@db/services/scope";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { candleSource } from "@shared/telegram-chart/contract";
import { GET } from "../app/telegram/chart/[chartId]/[[...resource]]/route";

const client = new PGlite();
const database = drizzle(client, { schema });
const testToken = "test-bot-key-for-owner-isolation";
const firstAt = "2026-11-01T15:00:00Z";
let chartId: string;

beforeAll(async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "234");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", testToken);
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: This uses the same Drizzle schema and queries on the PGlite test driver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  const invite = await issueTelegramInvitation("@Fixture_Owner");
  if (!(await redeemTelegramInvitation(invite, "Fixture_Owner", "123")))
    throw new Error("Unable to seed the signed-in chart owner.");
  const alice = accessScopeForUser("telegram:123");
  await ensureScope(alice);
  await ensureScope(accessScopeForUser("telegram:234"));
  chartId = await saveWorkspacePriceChart(alice, {
    name: "엔비디아",
    symbol: "NVDA",
    candles: [
      { at: firstAt, close: 11, open: 10, high: 12, low: 9, volume: 50 },
    ],
    visibleFrom: firstAt,
    interval: "1d",
    timeZone: "America/New_York",
    unit: "USD",
    period: { kind: "latest", count: 1 },
    from: null,
    through: null,
    complete: true,
    source: candleSource,
    movingAverages: [],
  });
}, 20_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await client.close();
});

function launch(user: number, signedAt = Math.floor(Date.now() / 1000)) {
  const fields = new URLSearchParams({
    auth_date: String(signedAt),
    query_id: "test-query",
    user: JSON.stringify({ id: user, first_name: "Tester" }),
  });
  const key = createHmac("sha256", "WebAppData").update(testToken).digest();
  const check = [...fields].map(([k, v]) => `${k}=${v}`).join("\n");
  fields.set("hash", createHmac("sha256", key).update(check).digest("hex"));
  return fields.toString();
}
function get(resource: string[], initData?: string) {
  const request = new Request(
    `https://example.test/telegram/chart/${chartId}/${resource.join("/")}`,
    { headers: initData ? { "x-telegram-init-data": initData } : {} }
  );
  return GET(request, { params: Promise.resolve({ chartId, resource }) });
}

it("serves a data-free Mini App shell and verifies an invited chart owner's signature for data", async () => {
  const shell = await get([]);
  const html = await shell.text();
  expect(shell.status).toBe(200);
  expect(html).toContain("telegram.org/js/telegram-web-app.js");
  expect(html).not.toContain("NVDA");
  const owner = await get(["data"], launch(123));
  expect(owner.status).toBe(200);
  expect(await owner.json()).toMatchObject({ symbol: "NVDA" });
  expect((await get(["studies", "sma"], launch(123))).status).toBe(200);
});

it("keeps a web login and Telegram identity separate even when their account IDs have the same digits", async () => {
  const web = accessScopeForUser("better-auth:123");
  const telegram = accessScopeForUser("telegram:123");
  expect(web.workspaceId).not.toBe(telegram.workspaceId);
  await ensureScope(web);
  const [row] = await database
    .select()
    .from(schema.priceCharts)
    .where(eq(schema.priceCharts.id, chartId));
  if (!row) throw new Error("Missing original chart");
  const [webChart] = await database
    .insert(schema.priceCharts)
    .values({
      workspaceId: web.workspaceId,
      createdByUserId: web.userId,
      snapshot: row.snapshot,
    })
    .returning({ id: schema.priceCharts.id });
  if (!webChart) throw new Error("Unable to create web chart");
  const request = new Request(
    "https://example.test/telegram/chart/" + webChart.id + "/data",
    {
      headers: { "x-telegram-init-data": launch(123) },
    }
  );
  const response = await GET(request, {
    params: Promise.resolve({ chartId: webChart.id, resource: ["data"] }),
  });
  expect(response.status).toBe(404);
  expect(await readWorkspacePriceChart(web, chartId)).toBeNull();
});

it.each([["data"], ["history"], ["studies", "sma"]])(
  "denies every private resource (%s) to other invited users, stale, tampered and absent launch data",
  async (...resource) => {
    const responses = await Promise.all(
      [
        undefined,
        launch(234),
        launch(345),
        launch(123, 0),
        launch(234).replace("234", "123"),
      ].map((auth) => get(resource, auth))
    );
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  }
);

it("consumes one username-bound link once across concurrent attempts and keeps only the numeric grant", async () => {
  const token = await issueTelegramInvitation("fresh_fixture");
  await expect(issueTelegramInvitation("Fresh_Fixture")).rejects.toThrow(
    "already exists"
  );
  expect(await redeemTelegramInvitation(token, "other_fixture", "888")).toBe(
    false
  );
  expect(
    await redeemTelegramInvitation(
      "i_" + "x".repeat(43),
      "fresh_fixture",
      "888"
    )
  ).toBe(false);
  expect(await isInvitedTelegramUser("888")).toBe(false);
  const results = await Promise.all([
    redeemTelegramInvitation(token, "FRESH_fixture", "888"),
    redeemTelegramInvitation(token, "FRESH_fixture", "888"),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await redeemTelegramInvitation(token, "fresh_fixture", "889")).toBe(
    false
  );
  expect(await isInvitedTelegramUser("889")).toBe(false);
  expect(await isInvitedTelegramUser("888")).toBe(true);
  const renamed = await issueTelegramInvitation("changed_fixture");
  expect(
    await redeemTelegramInvitation(renamed, "changed_fixture", "888")
  ).toBe(false);
});

it("expires an unused link, allows reissue, and never persists its plaintext", async () => {
  const expired = await issueTelegramInvitation("expiry_fixture");
  await client.exec(
    "UPDATE telegram_invitations SET created_at = now() - interval '3 hours', expires_at = now() - interval '1 hour' WHERE expected_username = 'expiry_fixture'"
  );
  expect(await redeemTelegramInvitation(expired, "expiry_fixture", "777")).toBe(
    false
  );
  const fresh = await issueTelegramInvitation("expiry_fixture");
  expect(await redeemTelegramInvitation(expired, "expiry_fixture", "777")).toBe(
    false
  );
  expect(await redeemTelegramInvitation(fresh, "expiry_fixture", "777")).toBe(
    true
  );
  const rows = await client.query(
    "SELECT * FROM telegram_invitations WHERE expected_username='expiry_fixture'"
  );
  expect(JSON.stringify(rows.rows)).not.toContain(fresh);
  await expect(issueTelegramInvitation("expiry_fixture")).rejects.toThrow(
    "already exists"
  );
});
