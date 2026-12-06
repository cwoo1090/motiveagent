import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { ensureScope } from "@db/services/scope";
import {
  findDreamConnections,
  listDreamConnectionCandidates,
  recallDreamConnectionHints,
} from "@db/services/personal-dream-recall";
import { claimSession } from "@db/services/sessions";
import {
  forgetPersonalNote,
  readPersonalNote,
  savePersonalNote,
} from "@db/services/personal-notes";
import {
  enrollPersonalDream,
  claimPersonalDream,
  finishPersonalDream,
  failPersonalDream,
  forgetPersonalDream,
} from "@db/services/personal-dreams";
import type { DreamChange, DreamNote } from "@shared/personal-memory/dreaming";

const client = new PGlite();
const database = drizzle(client, { schema });
const owner = { workspaceId: "test", userId: "alice" };
const stranger = { workspaceId: "test", userId: "bob" };
const scopeKey = "alice-dream-v1";
const namespace = "development";
const base = Date.now();
const minute = (increment: number) => new Date(base + increment * 60_000);
const session1 = "alice-first",
  session2 = "alice-second";
const question1 =
  "For Hyne I want confirmed orders rather than a spending forecast.";
const question2 = "For Mirae suppliers I want confirmed orders, not guidance.";

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the PostgreSQL transport is replaced by an isolated in-memory driver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite implements the Drizzle operations used by these services.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(owner);
  await ensureScope(stranger);
  await claimSession(owner, session1);
  await claimSession(owner, session2);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

async function save(
  sessionId: string,
  text: string,
  id: string = randomUUID(),
  revision = 0,
  sourceId = sessionId,
  title = "Checking confirmed orders"
) {
  await savePersonalNote(
    owner,
    scopeKey,
    {
      id,
      title,
      body: text,
      expectedRevision: revision,
      sources: [
        {
          kind: "user_message",
          sessionId,
          sourceId,
          observedAt: minute(0).toISOString(),
          text,
        },
      ],
    },
    randomUUID()
  );
  return id;
}
async function setup() {
  const first = await save(session1, question1),
    second = await save(session2, question2);
  await enrollPersonalDream(namespace, owner, scopeKey, session1, minute(1));
  return { first, second };
}
async function claim(at = 20) {
  const job = await claimPersonalDream(namespace, minute(at));
  if (!job) throw new Error("Expected a dream job");
  return job;
}
function proposal(
  notes: DreamNote[]
): Exclude<DreamChange, null | { action: "retire" }> {
  return {
    action: "write",
    target: null,
    title: "Orders vs plans",
    applicationScope: "Supplier-order research",
    interpretation:
      "In these two investigations the investor checked actual orders.",
    openQuestion: null,
    citations: notes.map((n) => ({
      noteId: n.id,
      noteRevision: n.revision,
      sourceIndex: 0,
      role: "support",
      excerpt: n.sources[0]?.text ?? "",
    })),
  };
}

it("bootstraps existing notes only for the verified enrolled namespace, waits for quiet, and checkpoints a pass without generating another dream", async () => {
  const { first } = await setup();
  await enrollPersonalDream("wrong", stranger, scopeKey, session1, minute(1));
  expect(await claimPersonalDream("wrong", minute(20))).toBeNull();
  expect(await claimPersonalDream(namespace, minute(15))).toBeNull();
  const claims = await Promise.all([
    claimPersonalDream(namespace, minute(20)),
    claimPersonalDream(namespace, minute(20)),
  ]);
  const active = claims.filter((j) => j !== null);
  expect(active).toHaveLength(1);
  const job = active[0];
  if (!job) throw new Error("Missing job");
  await finishPersonalDream(job, proposal(job.notes), minute(21));
  await finishPersonalDream(job, proposal(job.notes), minute(22));
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toHaveLength(1);
  expect(await claimPersonalDream(namespace, minute(23))).toBeNull();
  expect(await readPersonalNote(owner, scopeKey, first)).toMatchObject({
    revision: 1,
    kind: "research",
  });
});

it("revisits checkpointed Telegram notes and connects separate investigations from the same room", async () => {
  const telegram = {
    workspaceId: "telegram-workspace",
    userId: "telegram:1001",
  };
  const room = "telegram-room";
  await ensureScope(telegram);
  await claimSession(telegram, room);
  const firstSource = {
    sessionId: room,
    sourceId: "message:one",
    observedAt: minute(0).toISOString(),
    kind: "user_message" as const,
    text: question1,
  };
  const secondSource = {
    ...firstSource,
    sourceId: "message:two",
    observedAt: minute(1).toISOString(),
    text: question2,
  };
  const common = {
    ...telegram,
    scopeKey,
    revision: 1,
    dreamedRevision: 1,
    updatedAt: minute(2),
  };
  const first = {
    ...common,
    id: randomUUID(),
    questionOrigin: firstSource,
    lastOperationId: "one",
    content: { title: question1, body: question1, sources: [firstSource] },
  };
  const second = {
    ...common,
    id: randomUUID(),
    questionOrigin: secondSource,
    lastOperationId: "two",
    content: { title: question2, body: question2, sources: [secondSource] },
  };
  const duplicate = {
    ...second,
    id: randomUUID(),
    questionOrigin: firstSource,
    lastOperationId: "duplicate",
  };
  await database
    .insert(schema.personalNotes)
    .values([first, second, duplicate]);
  await database.insert(schema.personalDreamScopes).values({
    ...telegram,
    namespace,
    scopeKey,
    lastActivityAt: minute(2),
    availableAt: minute(2),
  });
  expect(await claimPersonalDream(namespace, minute(16))).toBeNull();
  const job = await claim(20);
  expect(job.changedNoteIds).toEqual(
    expect.arrayContaining([first.id, second.id])
  );
  const original = job.notes.find(({ id }) => id === first.id);
  const independent = job.notes.find(({ id }) => id === second.id);
  const copiedCase = job.notes.find(({ id }) => id === duplicate.id);
  if (!original || !independent || !copiedCase)
    throw new Error("Missing same-room cases.");
  await expect(
    finishPersonalDream(job, proposal([original, copiedCase]), minute(21))
  ).rejects.toThrow("independently");
  await finishPersonalDream(job, proposal([original, independent]), minute(21));
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toHaveLength(1);
  const remaining = await claim(22);
  expect(remaining.changedNoteIds).toEqual([duplicate.id]);
  await finishPersonalDream(remaining, null, minute(23));
  expect(await claimPersonalDream(namespace, minute(24))).toBeNull();
});

it("checks exact quotes, independent supporting sessions and a changed anchor before committing or advancing", async () => {
  await setup();
  const job = await claim();
  const write = proposal(job.notes);
  const [a, b] = write.citations;
  if (!a || !b) throw new Error("Missing citations");
  await expect(
    finishPersonalDream(
      job,
      { ...write, citations: [a, { ...b, excerpt: "invented opinion" }] },
      minute(21)
    )
  ).rejects.toThrow("current source");
  await expect(
    finishPersonalDream(
      job,
      { ...write, citations: [a, { ...b, role: "limit" }] },
      minute(21)
    )
  ).rejects.toThrow("independently");
  await failPersonalDream(job, minute(21));
  expect(await claimPersonalDream(namespace, minute(24))).toBeNull();
  const retry = await claim(27);
  expect(retry.leaseToken).not.toBe(job.leaseToken);
  await finishPersonalDream(job, write, minute(28));
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toHaveLength(0);
  await finishPersonalDream(retry, null, minute(28));
  expect(await claimPersonalDream(namespace, minute(29))).toBeNull();
});

it("keeps a one-off user request as a limit while allowing independent, enduring statements to support a connection", async () => {
  const { first, second } = await setup();
  await claimSession(owner, "exception");
  const local = await save(
    "exception",
    "이번에는 이 회사의 재고 회전일수만 보고 싶어."
  );
  const job = await claim();
  const all = proposal(job.notes);
  const c = all.citations.find((ref) => ref.noteId === local);
  const s = all.citations.find((ref) => ref.noteId === first);
  if (!c || !s) throw new Error("Missing fixture citations.");
  await expect(
    finishPersonalDream(
      job,
      { ...all, citations: [s, { ...c, excerpt: "재고 회전일수" }] },
      minute(21)
    )
  ).rejects.toThrow("one-off");
  c.role = "limit";
  await finishPersonalDream(job, all, minute(21));
  const [stored] = await database.select().from(schema.personalDreamInsights);
  expect(stored?.content?.citations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ noteId: second, role: "support" }),
      expect.objectContaining({ noteId: local, role: "limit" }),
    ])
  );
});

it("drops a stale lease after a new conversation or edit and invalidates derived content atomically on correction or deletion", async () => {
  const { first, second } = await setup();
  const original = await claim();
  await enrollPersonalDream(namespace, owner, scopeKey, session2, minute(21));
  await finishPersonalDream(original, proposal(original.notes), minute(21));
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toHaveLength(0);
  const next = await claim(37);
  await finishPersonalDream(next, proposal(next.notes), minute(38));
  expect(
    (await database.select().from(schema.personalDreamInsights))[0]?.content
  ).toBeTruthy();
  await save(
    session2,
    "This is local to this investment.",
    second,
    1,
    "correction"
  );
  expect(
    (await database.select().from(schema.personalDreamInsights))[0]?.content
  ).toBeNull();
  const corrected = await claim(55);
  await forgetPersonalNote(
    owner,
    scopeKey,
    { id: first, expectedRevision: 1 },
    randomUUID()
  );
  await finishPersonalDream(corrected, proposal(corrected.notes), minute(56));
  expect(
    (await database.select().from(schema.personalDreamInsights))[0]?.content
  ).toBeNull();
});

it("suppresses forgotten support across copied notes, dropped limits and wording changes; new user evidence permits reconsideration", async () => {
  const { first, second } = await setup();
  await claimSession(owner, "exception");
  const exception = await save(
    "exception",
    "Only for equipment makers. For retailers I want turnover."
  );
  const job = await claim();
  const limited = proposal(job.notes);
  limited.citations = limited.citations.map((c) =>
    c.noteId === exception ? { ...c, role: "limit" } : c
  );
  await finishPersonalDream(job, limited, minute(21));
  const [insight] = await database.select().from(schema.personalDreamInsights);
  if (!insight) throw new Error("Missing insight");
  expect(
    await forgetPersonalDream(
      stranger,
      scopeKey,
      insight.id,
      insight.revision,
      minute(22)
    )
  ).toEqual({ status: "not_found" });
  await forgetPersonalDream(
    owner,
    scopeKey,
    insight.id,
    insight.revision,
    minute(22)
  );
  const copy = await save(
    session1,
    question1,
    randomUUID(),
    0,
    session1,
    "The same old message copied"
  );
  const retry = await claim(45);
  const sameMessages = retry.notes.filter((n) => [copy, second].includes(n.id));
  await finishPersonalDream(
    retry,
    { ...proposal(sameMessages), title: "Different phrasing" },
    minute(46)
  );
  expect(
    (await database.select().from(schema.personalDreamInsights)).filter(
      (r) => r.content
    )
  ).toHaveLength(0);
  expect((await readPersonalNote(owner, scopeKey, first))?.revision).toBe(1);
  await claimSession(owner, "alice-new");
  await save(
    "alice-new",
    "I explicitly check confirmed orders for this firm again.",
    copy,
    1
  );
  const fresh = await claim(65);
  await finishPersonalDream(
    fresh,
    proposal(fresh.notes.filter((n) => [copy, second].includes(n.id))),
    minute(66)
  );
  expect(
    (await database.select().from(schema.personalDreamInsights)).filter(
      (r) => r.content
    )
  ).toHaveLength(1);
});

it("does not acknowledge unrelated changed notes when a pass can write just one connection", async () => {
  await setup();
  await claimSession(owner, "third");
  const third = await save("third", "I count diluted shares for this company.");
  const job = await claim();
  await finishPersonalDream(
    job,
    proposal(job.notes.filter((n) => n.id !== third)),
    minute(21)
  );
  const remaining = await claim(22);
  expect(remaining.changedNoteIds).toEqual([third]);
  await finishPersonalDream(remaining, null, minute(23));
  expect(await claimPersonalDream(namespace, minute(24))).toBeNull();
});

it("parks repeated failures with no success checkpoint and revisits them after backoff", async () => {
  await setup();
  for (const at of [20, 26, 32]) {
    // oxlint-disable-next-line no-await-in-loop -- Each attempt advances the same lease and retry counter.
    const job = await claim(at);
    // oxlint-disable-next-line no-await-in-loop -- The next claim depends on this persisted failure.
    await failPersonalDream(job, minute(at + 1));
  }
  expect(await claimPersonalDream(namespace, minute(40))).toBeNull();
  expect(
    (
      await database
        .select()
        .from(schema.personalNotes)
        .where(eq(schema.personalNotes.scopeKey, scopeKey))
    ).every((n) => n.dreamedRevision === 0)
  ).toBe(true);
  const job = await claim(400);
  await finishPersonalDream(job, null, minute(401));
  expect(await claimPersonalDream(namespace, minute(402))).toBeNull();
});

it("defers a dream while a same-scope after-reply change is pending, including a capture enqueued in flight", async () => {
  await setup();
  const original = await claim();
  const pending = {
    ...owner,
    scopeKey,
    sessionId: session1,
    turnId: "pending",
    turnSequence: 5,
    observedAt: minute(20),
    sources: [],
  };
  await database.insert(schema.personalMemoryCaptures).values(pending);
  await finishPersonalDream(original, proposal(original.notes), minute(21));
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toHaveLength(0);
  expect(await claimPersonalDream(namespace, minute(30))).toBeNull();
  await database
    .update(schema.personalMemoryCaptures)
    .set({ disposition: "skipped", sources: null });
  const resumed = await claim(32);
  await finishPersonalDream(resumed, proposal(resumed.notes), minute(33));
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toHaveLength(1);
});

it("returns an open research hint when resuming a supported investigation", async () => {
  const first = await save(
    session1,
    "NET 단기 진입 전에 손익비부터 보여줘.",
    randomUUID(),
    0,
    "one",
    "NET 단기 진입"
  );
  await save(
    session2,
    "DDOG 단기 진입 계획도 손익비부터 보여줘.",
    randomUUID(),
    0,
    "two",
    "DDOG 단기 진입"
  );
  await enrollPersonalDream(namespace, owner, scopeKey, session1, minute(1));
  const job = await claim();
  const interpretation =
    "단기 진입을 검토하는 답변에 손익비를 함께 제시하면 도움이 될 수 있다.";
  await finishPersonalDream(
    job,
    {
      ...proposal(job.notes),
      title: "단기 진입과 손익비",
      applicationScope: "단기 진입 계획을 검토할 때",
      interpretation,
    },
    minute(21)
  );
  expect(
    await recallDreamConnectionHints(owner, scopeKey, "NET 다시 봐줘", [first])
  ).toMatchObject([{ scopedInterpretation: null }]);
  expect(
    await recallDreamConnectionHints(owner, scopeKey, "NET 장기 전망은?", [
      first,
    ])
  ).toEqual([]);
  const rows = await database
    .select()
    .from(schema.personalNotes)
    .where(eq(schema.personalNotes.scopeKey, scopeKey));
  expect(rows.some((r) => r.content?.kind === "profile")).toBe(false);
});

it("includes evidence-backed candidates even without matching scope words, within the owner's scope", async () => {
  const first = await save(
    session1,
    "HMM 실적에서 운임이 오른 건지 물량이 늘어난 건지 나눠 보고 싶어."
  );
  await save(
    session2,
    "머스크 실적도 운임 변화와 물동량 변화를 따로 확인하고 싶어."
  );
  await enrollPersonalDream(namespace, owner, scopeKey, session1, minute(1));
  const job = await claim();
  const interpretation =
    "운임 변화와 물동량 변화를 분리해 매출 증가분을 설명한다.";
  const connection = {
    ...proposal(job.notes),
    title: "운임과 물동량 기여도",
    applicationScope: "선사의 매출 변동을 분석할 때",
    interpretation,
  };
  await finishPersonalDream(job, connection, minute(21));

  const question =
    "짐라인 장사가 잘된 건 건당 더 받았기 때문이야, 더 많이 실었기 때문이야?";
  expect(
    await listDreamConnectionCandidates(owner, scopeKey, question, [])
  ).toMatchObject([{ applicationScope: connection.applicationScope }]);
  expect(
    await listDreamConnectionCandidates(stranger, scopeKey, question, [])
  ).toEqual([]);
  expect(
    await listDreamConnectionCandidates(owner, "other-scope", question, [])
  ).toEqual([]);

  const supporting = connection.citations.find(
    ({ noteId }) => noteId === first
  );
  if (!supporting) throw new Error("Missing the original supporting citation");
  const excerpt = "List the contractual terms before comparing procurement.";
  const newer = await Promise.all(
    Array.from({ length: 12 }, async (_, index) => {
      const id = randomUUID();
      const noteId = await save(
        session2,
        excerpt,
        randomUUID(),
        0,
        `terms-${String(index)}`
      );
      return {
        ...owner,
        id,
        scopeKey,
        revision: 1,
        evidenceFingerprint: id,
        premiseIds: [first, noteId].toSorted(),
        updatedAt: minute(22),
        content: {
          title: "Procurement terms",
          applicationScope: "Contract procurement",
          interpretation: excerpt,
          openQuestion: null,
          citations: [
            supporting,
            {
              noteId,
              noteRevision: 1,
              sourceIndex: 0,
              role: "support" as const,
              excerpt,
            },
          ],
        },
      };
    })
  );
  await database.insert(schema.personalDreamInsights).values(newer);
  const shortlist = await listDreamConnectionCandidates(
    owner,
    scopeKey,
    question,
    []
  );
  expect(shortlist).toHaveLength(12);
  expect(
    shortlist.every(
      (candidate) => candidate.applicationScope === "Contract procurement"
    )
  ).toBe(true);
  expect(
    await findDreamConnections(owner, scopeKey, { query: "물동량" })
  ).toMatchObject({ items: [{ title: connection.title }] });
  await forgetPersonalNote(
    owner,
    scopeKey,
    { id: first, expectedRevision: 1 },
    randomUUID()
  );
  expect(
    await listDreamConnectionCandidates(owner, scopeKey, question, [])
  ).toEqual([]);
});
