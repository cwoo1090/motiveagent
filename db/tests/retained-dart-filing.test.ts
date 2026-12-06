import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { readRetainedDartFiling } from "@db/services/retained-dart-filing";

const client = new PGlite();
const database = drizzle(client, { schema });
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The isolated PostgreSQL driver executes the same generated schema and reads.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite is an isolated substitute for the production Drizzle driver.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("returns only an observed, verified supply disclosure in this deployment and for the requested receipt", async () => {
  const receiptId = "20261201999999";
  const header = {
    receiptId,
    url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`,
    publishedAt: "2026-12-01T01:00:00.000Z",
    issuer: "공시예시",
    title: "단일판매·공급계약체결",
  };
  const document = {
    ...header,
    documentUrl: `https://dart.fss.or.kr/report/viewer.do?rcpNo=${receiptId}&dcmNo=999`,
    passages: ["계약금액 100원"],
    counterparties: [],
  };
  const observedAt = new Date("2026-12-01T01:03:00.000Z");
  const row = {
    receiptId,
    header,
    publishedAt: new Date(header.publishedAt),
    document,
    observedAt,
    availableAt: observedAt,
    state: "matched" as const,
    digest: "verified-by-stage",
  };
  await database.insert(schema.dartFilings).values([
    { ...row, namespace: "active" },
    { ...row, namespace: "unverified", digest: null },
    { ...row, namespace: "unsuccessful", state: "failed" },
    {
      ...row,
      namespace: "mismatched-receipt",
      document: { ...document, receiptId: "20261201999888" },
    },
  ]);
  expect(await readRetainedDartFiling("active", receiptId)).toEqual({
    document,
    retrievedAt: observedAt.toISOString(),
  });
  for (const scope of [
    "other",
    "unverified",
    "unsuccessful",
    "mismatched-receipt",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect each deliberately different stored state on the same connection.
    expect(await readRetainedDartFiling(scope, receiptId)).toBeNull();
  }
  expect(await readRetainedDartFiling("active", "20261201999888")).toBeNull();
});
