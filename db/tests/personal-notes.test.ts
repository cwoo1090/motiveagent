import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { relatedPersonalNotes } from "@db/services/related-personal-notes";
import {
  findPersonalNotes,
  forgetPersonalNote,
  readPersonalNote,
  readPersonalProfile,
  listPersonalMemoryCandidates,
  recallPersonalNotes,
  savePersonalNote,
} from "@db/services/personal-notes";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import type { PersonalNoteSource } from "@shared/personal-memory/schema";

const client = new PGlite();
const database = drizzle(client, { schema });
const alice = { userId: "alice", workspaceId: "shared" };
const bob = { userId: "bob", workspaceId: "shared" };
const key = "workspace-memory-key";

const message = {
  kind: "user_message",
  sessionId: "first-session",
  sourceId: "message-a",
  observedAt: "2026-11-30T12:30:00Z",
  text: "I'm comparing equipment orders.",
} as const satisfies PersonalNoteSource;
const filing = {
  kind: "tool_result",
  sessionId: "first-session",
  sourceId: "fetch-a",
  observedAt: "2026-11-30T12:31:00Z",
  text: "Capital spending increased.",
  toolName: "web_fetch",
  url: "https://example.com/filing",
} as const satisfies PersonalNoteSource;
const draft = {
  title: "Equipment orders",
  body: "A 12%_ increase needs a breakdown.",
  expectedRevision: 0,
  sources: [message, filing],
};

it("promotes only short verified user statements, and reflects revision, demotion and owner scope", async () => {
  const id = randomUUID();
  const requested =
    "For company comparisons, always state the fiscal-year end.";
  const current = {
    ...draft,
    id,
    kind: "profile" as const,
    sources: [{ ...message, text: requested }],
  };
  await expect(
    savePersonalNote(
      alice,
      key,
      { ...current, sources: [filing] },
      "public-only"
    )
  ).rejects.toThrow("verified quote from the user");
  await expect(
    savePersonalNote(
      alice,
      key,
      { ...current, sources: [message, filing] },
      "mixed"
    )
  ).rejects.toThrow("verified quote from the user");
  await savePersonalNote(alice, key, current, "start-profile");
  const indexed = { id, revision: 1, title: draft.title, statement: requested };
  expect((await readPersonalProfile(alice, key)).items).toContainEqual(indexed);
  expect(
    (await recallPersonalNotes(alice, key)).items.map((entry) => entry.id)
  ).not.toContain(id);
  expect(
    (await findPersonalNotes(alice, key, {})).items.map((entry) => entry.id)
  ).toContain(id);
  expect((await readPersonalProfile(bob, key)).items).not.toContainEqual(
    indexed
  );
  const updated = "Always state both period ends when comparing two companies.";
  await savePersonalNote(
    alice,
    key,
    {
      ...current,
      expectedRevision: 1,
      sources: [{ ...message, text: updated }],
    },
    "correct-profile"
  );
  expect(
    (await readPersonalProfile(alice, key)).items.find((note) => note.id === id)
  ).toEqual({ ...indexed, revision: 2, statement: updated });
  expect(
    (await listPersonalMemoryCandidates(alice, key)).find(
      (note) => note.id === id
    )
  ).toMatchObject({
    kind: "profile",
    revision: 2,
    sources: [{ text: updated }],
  });
  await savePersonalNote(
    alice,
    key,
    { ...current, kind: "research", expectedRevision: 2, sources: [filing] },
    "demote-profile"
  );
  expect(
    (await readPersonalProfile(alice, key)).items.find((note) => note.id === id)
  ).toBeUndefined();
  expect(await readPersonalNote(alice, key, id)).toMatchObject({
    revision: 3,
    kind: "research",
  });
});

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The PGlite driver uses the same Drizzle schema and query builders.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The PGlite driver uses the same SQL schema and Drizzle queries.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await ensureScope(alice);
  await ensureScope(bob);
  await claimSession(alice, message.sessionId);
  await claimSession(bob, "bobs-session");
}, 20_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("keeps selected source snapshots across sessions and verifies ownership on write and read", async () => {
  const id = randomUUID();
  const create = { ...draft, id };
  await expect(savePersonalNote(alice, key, create, "create")).resolves.toEqual(
    { id, revision: 1, status: "saved" }
  );
  await expect(readPersonalNote(alice, key, id)).resolves.toMatchObject({
    id,
    title: draft.title,
    body: draft.body,
    sources: [message, filing],
    revision: 1,
  });
  const otherScopes = [
    [bob, key],
    [{ ...alice, workspaceId: "other" }, key],
    [alice, "other-key"],
  ] as const;
  await Promise.all(
    otherScopes.map(async ([scope, scopeKey]) => {
      await expect(readPersonalNote(scope, scopeKey, id)).resolves.toBeNull();
      await expect(recallPersonalNotes(scope, scopeKey)).resolves.toEqual({
        items: [],
        hasMore: false,
        relatedCount: 0,
      });
      await expect(
        findPersonalNotes(scope, scopeKey, { query: "Equipment" })
      ).resolves.toEqual({ items: [], nextOffset: null });
    })
  );
  await expect(
    savePersonalNote(bob, key, { ...create, sources: [message] }, "unowned")
  ).rejects.toThrow("unavailable");
  await expect(
    savePersonalNote(
      alice,
      key,
      {
        ...create,
        expectedRevision: 1,
        sources: [{ ...message, sessionId: "bobs-session" }],
      },
      "unowned"
    )
  ).rejects.toThrow("unavailable");
  await expect(readPersonalNote(alice, key, id)).resolves.toMatchObject({
    revision: 1,
    sources: [message, filing],
  });
  const search = await findPersonalNotes(alice, key, { query: "%_" });
  expect(search.items).toContainEqual({ id, title: draft.title, revision: 1 });
  expect(await findPersonalNotes(alice, key, { query: "12%a" })).toEqual({
    items: [],
    nextOffset: null,
  });
});

it("supports corrections and retries without admitting stale edits or orphaning a forgotten source", async () => {
  const id = randomUUID();
  const input = { ...draft, id };
  await savePersonalNote(alice, key, input, "initial");
  const update = {
    ...input,
    body: "Only this company.",
    expectedRevision: 1,
    retainedSourceIndexes: [1],
    sources: [],
  };
  const revision2 = { id, revision: 2, status: "saved" };
  expect(await savePersonalNote(alice, key, update, "update")).toEqual(
    revision2
  );
  expect(await savePersonalNote(alice, key, update, "update")).toEqual(
    revision2
  );
  expect(await savePersonalNote(alice, key, input, "stale")).toEqual({
    id,
    revision: 2,
    status: "conflict",
  });
  expect(await readPersonalNote(alice, key, id)).toMatchObject({
    revision: 2,
    sources: [filing],
  });
  await expect(
    savePersonalNote(
      alice,
      key,
      { ...update, expectedRevision: 2 },
      "bad-index"
    )
  ).rejects.toThrow("source index");
  await expect(
    savePersonalNote(
      alice,
      key,
      { ...update, expectedRevision: 2, retainedSourceIndexes: [] },
      "no-source"
    )
  ).rejects.toThrow("verified sources");
  expect(
    await forgetPersonalNote(
      alice,
      key,
      { id, expectedRevision: 1 },
      "late-forget"
    )
  ).toEqual({ id, revision: 2, status: "conflict" });
  const forget = { id, expectedRevision: 2 };
  expect(await forgetPersonalNote(alice, key, forget, "forget")).toEqual({
    id,
    revision: 3,
    status: "forgotten",
  });
  expect(await forgetPersonalNote(alice, key, forget, "forget")).toEqual({
    id,
    revision: 3,
    status: "forgotten",
  });
  expect(await readPersonalNote(alice, key, id)).toBeNull();
  expect(
    (await recallPersonalNotes(alice, key)).items.map((note) => note.id)
  ).not.toContain(id);
  expect(
    (await findPersonalNotes(alice, key, { query: "Only this company" })).items
  ).toEqual([]);
  expect(await savePersonalNote(alice, key, input, "delayed-initial")).toEqual({
    id,
    revision: 3,
    status: "conflict",
  });
  const [tombstone] = await database
    .select()
    .from(schema.personalNotes)
    .where(eq(schema.personalNotes.id, id));
  expect(tombstone?.content).toBeNull();
});

it("can reopen and retain a saved excerpt after the original session is no longer available", async () => {
  const id = randomUUID();
  const source = { ...filing, sessionId: "expired-session" };
  await claimSession(alice, source.sessionId);
  await savePersonalNote(
    alice,
    key,
    { ...draft, id, sources: [source] },
    "pin"
  );
  await database
    .delete(schema.agentSessions)
    .where(eq(schema.agentSessions.sessionId, source.sessionId));
  expect(await readPersonalNote(alice, key, id)).toMatchObject({
    sources: [source],
  });
  expect(
    await savePersonalNote(
      alice,
      key,
      {
        ...draft,
        id,
        expectedRevision: 1,
        sources: [],
        retainedSourceIndexes: [0],
        body: "The filing was read last quarter.",
      },
      "retain"
    )
  ).toMatchObject({ status: "saved", revision: 2 });
  expect(await readPersonalNote(alice, key, id)).toMatchObject({
    sources: [source],
  });
});

it("admits only one writer for each note revision and fences delayed creation", async () => {
  const id = randomUUID();
  const input = { ...draft, id };
  const created = await Promise.all([
    savePersonalNote(alice, key, input, "writer-a"),
    savePersonalNote(alice, key, input, "writer-b"),
  ]);
  expect(created.map((result) => result.status).toSorted()).toEqual([
    "conflict",
    "saved",
  ]);
  const forgottenId = randomUUID();
  expect(
    await forgetPersonalNote(
      alice,
      key,
      { id: forgottenId, expectedRevision: 0 },
      "cancel"
    )
  ).toMatchObject({ status: "forgotten" });
  expect(
    await savePersonalNote(alice, key, { ...input, id: forgottenId }, "late")
  ).toMatchObject({ status: "conflict" });
});

it("finds older company questions in current notes and source passages, ahead of unrelated recent earnings notes", async () => {
  const scopeKey = "query-recall";
  const sources = [message];
  const row = {
    ...alice,
    scopeKey,
    revision: 1,
    lastOperationId: "seed-recall",
    updatedAt: new Date("2026-11-01T00:00:00Z"),
  };
  const supplier = {
    id: randomUUID(),
    title: "장비사 주문 확인",
    body: "발주 품목은 아직 미확인.",
    sources: [
      {
        ...message,
        text: "SK하이닉스의 설비투자가 장비사 수주로 이어지는지가 궁금해.",
      },
    ],
  };
  const margin = {
    id: randomUUID(),
    title: "하이닉스 이익률",
    body: "지난 분기 이익률을 추적.",
    sources,
  };
  const noise = {
    title: "현대차 분기 실적",
    body: "IT costs and supply-chain certificates. 딜러 재고를 확인.",
    sources,
  };
  await database.insert(schema.personalNotes).values([
    {
      ...row,
      id: supplier.id,
      content: {
        title: supplier.title,
        body: supplier.body,
        sources: supplier.sources,
      },
    },
    {
      ...row,
      id: margin.id,
      content: { title: margin.title, body: margin.body, sources },
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      ...row,
      id: randomUUID(),
      content: noise,
      updatedAt: new Date(Date.UTC(2026, 10, 2 + i)),
    })),
    {
      ...row,
      id: randomUUID(),
      content: { ...noise, title: "하이닉스 프로필", kind: "profile", sources },
    },
    { ...row, id: randomUUID(), content: null },
    {
      ...row,
      id: randomUUID(),
      content: { ...noise, title: "에코프로비엠의 재고" },
    },
    {
      ...row,
      ...bob,
      id: randomUUID(),
      content: { ...noise, title: "하이닉스와 장비사" },
    },
    {
      ...row,
      scopeKey: "another-recall-scope",
      id: randomUUID(),
      content: { ...noise, title: "하이닉스와 장비사" },
    },
  ]);
  expect((await recallPersonalNotes(alice, scopeKey)).items).not.toContainEqual(
    expect.objectContaining({ id: supplier.id })
  );
  const found = await relatedPersonalNotes(
    alice,
    scopeKey,
    "하이닉스를 다시 봐줘"
  );
  expect(found).toEqual([
    { id: margin.id, title: margin.title, revision: 1 },
    { id: supplier.id, title: supplier.title, revision: 1 },
  ]);
  const aliases = ["000660 실적", "SK hynix earnings", "하닉 다시 봐줘"];
  await Promise.all(
    aliases.map(async (query) => {
      expect(await relatedPersonalNotes(alice, scopeKey, query)).toEqual(found);
    })
  );
  expect(
    (
      await relatedPersonalNotes(
        alice,
        scopeKey,
        "하이닉스의 장비사 수주 실적",
        1
      )
    ).map((r) => r.id)
  ).toEqual([supplier.id]);
  expect(
    await relatedPersonalNotes(
      alice,
      scopeKey,
      "마이크론의 재고와 실적도 다시 봐줘"
    )
  ).toEqual([]);
  expect(await relatedPersonalNotes(alice, scopeKey, "CAT")).toEqual([]);
  expect(await relatedPersonalNotes(alice, scopeKey, "에코프로 재고")).toEqual(
    []
  );
  expect(await relatedPersonalNotes(alice, scopeKey, "다시 봐줘")).toEqual([]);
});

it("identifies one-letter tickers in the question without matching initials or share classes in saved evidence", async () => {
  const scopeKey = "short-ticker-recall";
  const entries = [
    {
      id: randomUUID(),
      title: "결제 건수",
      text: "Visa disclosed growth in processing volume.",
    },
    {
      id: randomUUID(),
      title: "소비 둔화",
      text: "The latest $V report covers card volume.",
    },
    {
      id: randomUUID(),
      title: "신차 판매",
      text: "NYSE:F published vehicle deliveries.",
    },
    {
      id: randomUUID(),
      title: "계측기",
      text: "$A reported capital equipment sales.",
    },
    {
      id: randomUUID(),
      title: "다른 주제",
      text: "A study of class A shares, exhibit V and grade F.",
    },
  ];
  await database.insert(schema.personalNotes).values(
    entries.map(({ id, title, text }) => ({
      userId: alice.userId,
      workspaceId: alice.workspaceId,
      scopeKey,
      id,
      revision: 1,
      lastOperationId: "seed-short-ticker",
      content: { title, body: title, sources: [{ ...message, text }] },
    }))
  );
  const titlesFor = async (query: string) =>
    (await relatedPersonalNotes(alice, scopeKey, query))
      .map((row) => row.title)
      .toSorted();
  await Promise.all(
    ["V 다시 봐줘", "$v", "V를 확인해줘", "비자"].map(async (query) => {
      expect(await titlesFor(query)).toEqual(["결제 건수", "소비 둔화"]);
    })
  );
  expect(await titlesFor("F")).toEqual(["신차 판매"]);
  expect(await titlesFor("check $a.")).toEqual(["계측기"]);
  await Promise.all(
    ["a", "I", "v", "f"].map(async (query) => {
      expect(await titlesFor(query)).toEqual([]);
    })
  );
});

it("reopens a session's own older research even when its subject is absent from the latest request", async () => {
  const noteKey = "transcript-targets";
  const origin = {
    ...message,
    sourceId: "message:net",
    text: "크라우드플레어",
  };
  const id = randomUUID();
  await savePersonalNote(
    alice,
    noteKey,
    { ...draft, id, title: "NET", sources: [origin] },
    "seed-net"
  );
  const other = { ...message, sessionId: "unrelated-investigations" };
  await claimSession(alice, other.sessionId);
  await Promise.all(
    Array.from({ length: 10 }, () => {
      const entry = { ...draft, id: randomUUID(), sources: [other] };
      return savePersonalNote(alice, noteKey, entry, entry.id);
    })
  );
  expect(
    (await recallPersonalNotes(alice, noteKey)).items.some((n) => n.id === id)
  ).toBe(false);
  const session = {
    id: origin.sessionId,
    sourceIds: [origin.sourceId],
    reviewOnly: true,
  };
  const sessionNotes = await listPersonalMemoryCandidates(
    alice,
    noteKey,
    "그 관점으로",
    session
  );
  expect(sessionNotes.map((note) => note.id)).toEqual([id]);
  expect(await listPersonalMemoryCandidates(bob, noteKey, "", session)).toEqual(
    []
  );
});

it("finds an older matching profile beyond the chat recall limit for a scoped session correction", async () => {
  const profileKey = "older-profile-search";
  const save = async (text: string) => {
    const id = randomUUID();
    await savePersonalNote(
      alice,
      profileKey,
      {
        ...draft,
        id,
        kind: "profile",
        title: text,
        body: text,
        sources: [{ ...message, sourceId: `message:${id}`, text }],
      },
      id
    );
    return id;
  };
  const older = await save("I always compare dividend coverage.");
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      save(`I prefer illustration style number ${String(i)}.`)
    )
  );
  expect(
    (await readPersonalProfile(alice, profileKey)).items.some(
      (n) => n.id === older
    )
  ).toBe(false);
  const options = { id: message.sessionId, sourceIds: [], reviewOnly: true };
  const candidates = await listPersonalMemoryCandidates(
    alice,
    profileKey,
    "Now change how dividend coverage is compared.",
    options
  );
  expect(candidates[0]?.id).toBe(older);
  expect(candidates[0]?.sources[0]?.observedAt).toBe(message.observedAt);
  expect(
    await listPersonalMemoryCandidates(bob, profileKey, "dividend", options)
  ).toEqual([]);
});
