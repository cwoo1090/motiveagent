import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { loadPersonalDreamContext } from "@db/services/personal-dream-context";
import { ensureScope } from "@db/services/scope";
import { accessScopeForUser } from "@shared/identity/access-scope";
import type { PersonalNoteSource } from "@shared/personal-memory/schema";

const client = new PGlite();
const database = drizzle(client, { schema });
const owner = accessScopeForUser("better-auth:dream-investor");
const other = accessScopeForUser("better-auth:other-investor");
const scopeKey = "fixture-webchat-key";

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The driver is swapped only for this test and its schema matches the application database.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite exercises the production schema and transaction with a local driver.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(owner);
  await ensureScope(other);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

function row(body: string, sessionId: string, age: number) {
  const id = randomUUID();
  const updatedAt = new Date(Date.UTC(2026, 10, 30) - age * 86_400_000);
  const sources: PersonalNoteSource[] = [
    {
      kind: "user_message",
      sessionId,
      sourceId: `msg:${id}`,
      text: body,
      observedAt: updatedAt.toISOString(),
    },
  ];
  return {
    ...owner,
    scopeKey,
    id,
    revision: 1,
    updatedAt,
    lastOperationId: id,
    content: { title: body, body, sources, kind: "research" as const },
  };
}
function context(changed: string[], linked: string[] = []) {
  return Database.db.transaction((tx) =>
    loadPersonalDreamContext(tx, owner, scopeKey, changed, linked)
  );
}

it("discovers a much older cross-company interest using independent user statements and keeps an exception", async () => {
  const recent = row(
    "SK하이닉스 설비투자보다 확정 발주를 알고 싶어",
    "recent",
    1
  );
  const old = row("다른 장비사는 확정 수주와 실제 납품을 비교할게", "old", 55);
  const exception = row(
    "발주만 보는 건 장비사에 한정해. 은행에서는 예대마진을 봐.",
    "recent",
    45
  );
  const copied = row(
    "SK하이닉스 설비투자보다 확정 발주를 알고 싶어",
    "recent",
    2
  );
  const unrelated = row(
    "SK하이닉스 재고자산 회전일수가 궁금해",
    "inventory",
    4
  );
  const publicOnly = row("공시에서 대규모 발주가 확인됐다", "public", 3);
  const privateRow = row(
    "장비사 발주와 수주는 이 고객의 관심이다",
    "private",
    2
  );
  const publicSource = {
    kind: "tool_result" as const,
    sessionId: "public",
    sourceId: "call:test",
    toolName: "web_fetch",
    url: "https://example.com/report",
    observedAt: recent.updatedAt.toISOString(),
    text: "The supplier reports an order.",
  };
  old.content.sources.unshift(publicSource);
  const irrelevant = Array.from({ length: 10 }, (_, i) =>
    row("은행의 대출손실충당금 추이", `bank-${String(i)}`, i)
  );
  await database.insert(schema.personalNotes).values([
    recent,
    old,
    exception,
    copied,
    unrelated,
    ...irrelevant,
    {
      ...publicOnly,
      content: { ...publicOnly.content, sources: [publicSource] },
    },
    { ...privateRow, ...other },
    { ...privateRow, scopeKey: "another-namespace" },
  ]);
  const result = await context([recent.id]);
  expect(result.map((r) => r.id)).toEqual([recent.id, exception.id, old.id]);
  expect(result.at(-1)?.sources).toEqual(old.content.sources);
});

it("retrieves an older Telegram note from the same chat by independent original evidence", async () => {
  const telegram = accessScopeForUser("telegram:1001");
  await ensureScope(telegram);
  const recent = {
    ...row("SK하이닉스 장비 확정 발주를 알고 싶어", "same-chat", 1),
    ...telegram,
  };
  const older = {
    ...row("삼성전자 장비 확정 발주와 실제 납품을 비교할게", "same-chat", 55),
    ...telegram,
  };
  const copy = {
    ...row("확정 발주를 알고 싶어", "same-chat", 2),
    ...telegram,
    content: recent.content,
  };
  await database.insert(schema.personalNotes).values([recent, older, copy]);
  const result = await Database.db.transaction((tx) =>
    loadPersonalDreamContext(tx, telegram, scopeKey, [recent.id], [])
  );
  expect(result.map(({ id }) => id)).toEqual([recent.id, older.id]);
});

it("prioritizes declared parents, excludes forgotten/foreign notes and caps repeated matches", async () => {
  const current = row("Select confirmed orders across vendors.", "new", 0);
  const pinned = row("Use pricing power in this brand analysis.", "prior", 20);
  const forgotten = row("Review the order backlog", "withdrawn", 1);
  const exception = row(
    "Check orders only for the semiconductor segment.",
    "exception",
    90
  );
  const matches = Array.from({ length: 16 }, (_, i) =>
    row(
      "Check the order backlog of tool suppliers.",
      `orders-${String(i)}`,
      i + 2
    )
  );
  await database
    .insert(schema.personalNotes)
    .values([
      current,
      pinned,
      exception,
      ...matches,
      { ...forgotten, content: null },
    ]);
  const result = await context([current.id, forgotten.id], [pinned.id]);
  expect(result).toHaveLength(12);
  expect(result.slice(0, 2).map((r) => r.id)).toEqual([current.id, pinned.id]);
  expect(result.map((r) => r.id)).toContain(exception.id);
  expect(result.map((r) => r.id)).not.toContain(forgotten.id);
  expect(new Set(result.map((r) => r.id)).size).toBe(12);
  expect(await context([forgotten.id])).toEqual([]);
});
