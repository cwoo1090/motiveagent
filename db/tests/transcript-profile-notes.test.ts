import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  claimPersonalMemoryCapture,
  completePersonalMemoryCapture,
  enqueuePersonalMemoryCapture,
} from "@db/services/personal-memory-captures";
import { enrollPersonalDream } from "@db/services/personal-dreams";
import {
  forgetPersonalNote,
  readPersonalProfile,
} from "@db/services/personal-notes";
import {
  claimPersonalTranscriptReview,
  finishPersonalTranscriptReview,
} from "@db/services/personal-transcript-reviews";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import type { SessionNoteSource } from "@shared/personal-memory/schema";

const client = new PGlite();
const database = drizzle(client, { schema });
const owner = { workspaceId: "workspace", userId: "investor" };
const key = "personal";
const namespace = "development";
const firstSession = "first-webchat";
const laterSession = "later-webchat";
const epoch = Date.now();
const minute = (offset: number) => new Date(epoch + offset * 60_000);
const oldRule = "나는 기업을 분석할 때 항상 공시 원문을 먼저 확인해.";
const updatedRule = "앞으로 나는 기업을 분석할 때 실적 발표 자료부터 확인할래.";
const horizon = "나는 투자 계획을 세울 때 항상 손익비를 함께 봐.";

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the Drizzle transport changes; the migrated application schema is identical.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Isolated PGlite test transport.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);

beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(owner);
  for (const sessionId of [firstSession, laterSession]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each isolated session is registered in order.
    await claimSession(owner, sessionId);
  }
  await database.insert(schema.chats).values(
    [firstSession, laterSession].map((sessionId) => ({
      workspaceId: owner.workspaceId,
      sessionId,
      title: sessionId,
      channel: "channel:eve",
    }))
  );
  await enrollPersonalDream(namespace, owner, key, firstSession, minute(-60));
});

afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

function turn(
  sequence: number,
  text: string,
  sessionId = firstSession,
  observed = sequence - 45
) {
  const source = {
    kind: "user_message" as const,
    sessionId,
    sourceId: `message:user-${String(sequence)}`,
    observedAt: minute(observed).toISOString(),
    text,
  };
  const sources: [typeof source] = [source];
  return {
    turnId: `turn_${String(sequence)}`,
    turnSequence: sequence,
    sessionId,
    sources,
  };
}

function settled(input: ReturnType<typeof turn>) {
  const observedAt = new Date(input.sources[0].observedAt);
  return {
    ...owner,
    scopeKey: key,
    sessionId: input.sessionId,
    turnId: input.turnId,
    turnSequence: input.turnSequence,
    disposition: "skipped" as const,
    attempts: 1,
    observedAt,
    firstUserObservedAt: observedAt,
  };
}

function profile(
  source: Extract<SessionNoteSource, { kind: "user_message" }>,
  text = source.text
) {
  return {
    kind: "profile" as const,
    expectedRevision: 0,
    title: text,
    body: text,
    sources: [{ ...source, text }],
  };
}

async function review(at = 30) {
  const job = await claimPersonalTranscriptReview(namespace, minute(at));
  if (!job) throw new Error("Expected a leased transcript batch");
  return job;
}

async function saveInTurn(
  input: ReturnType<typeof turn>,
  target?: { id: string; revision: number }
) {
  await enqueuePersonalMemoryCapture(owner, key, input);
  const job = await claimPersonalMemoryCapture();
  if (!job) throw new Error("Expected a leased turn capture");
  await completePersonalMemoryCapture(job, {
    ...profile(input.sources[0]),
    ...(target && { id: target.id, expectedRevision: target.revision }),
  });
}

it("atomically saves a research note and two independent complete preferences from the same user message", async () => {
  const question = turn(0, "크라우드플레어를 새로 보려고 해.");
  const preferences = turn(1, `${oldRule} ${horizon}`);
  await database
    .insert(schema.personalMemoryCaptures)
    .values([settled(question), settled(preferences)]);
  const job = await review();
  const research = {
    kind: "research" as const,
    expectedRevision: 0,
    title: "크라우드플레어 진입 조사",
    body: "신규 진입을 검토한다.",
    sources: question.sources,
  };
  const horizonProfile = profile(preferences.sources[0], horizon);
  const valid = [horizonProfile, profile(preferences.sources[0], oldRule)];
  const invalid = profile(preferences.sources[0], "공시 원문을 먼저 확인해.");
  await expect(
    finishPersonalTranscriptReview(job, [research], [question, preferences], {
      profiles: [horizonProfile, invalid],
      now: minute(31),
    })
  ).rejects.toThrow(/profile|sentence|source|fresh/iu);
  expect(await database.select().from(schema.personalNotes)).toHaveLength(0);
  expect(
    await database.select().from(schema.personalTranscriptReviews)
  ).toMatchObject([{ throughOrdinal: 0, profileThroughOrdinal: 0 }]);
  await finishPersonalTranscriptReview(
    job,
    [research],
    [question, preferences],
    {
      profiles: valid,
      now: minute(32),
    }
  );
  const notes = await database.select().from(schema.personalNotes);
  expect(notes).toHaveLength(3);
  expect(notes.filter((n) => n.content?.kind === "research")).toMatchObject([
    { content: { sources: question.sources } },
  ]);
  const projection = await readPersonalProfile(owner, key);
  expect(projection.items.map((n) => n.statement).toSorted()).toEqual(
    [oldRule, horizon].toSorted()
  );
});

it("requires fresh user evidence for each profile even when the same full sentence appears in the lookback", async () => {
  const prior = turn(7, oldRule);
  const fresh = turn(8, horizon);
  const turns = Array.from({ length: 7 }, (_, i) => turn(i, "ㅇㅇ")).concat(
    prior,
    fresh
  );
  await database
    .insert(schema.personalMemoryCaptures)
    .values(turns.map(settled));
  await finishPersonalTranscriptReview(await review(), [], turns.slice(0, 8), {
    profiles: [],
    now: minute(31),
  });
  const next = await review(32);
  expect(next.turns.map((t) => t.turnId)).toContain(prior.turnId);
  expect(next.freshTurns.map((t) => t.turnId)).toEqual([fresh.turnId]);
  await expect(
    finishPersonalTranscriptReview(next, [], [prior, fresh], {
      profiles: [profile(prior.sources[0])],
      now: minute(33),
    })
  ).rejects.toThrow(/profile|sentence|source|fresh/iu);
  expect((await readPersonalProfile(owner, key)).items).toHaveLength(0);
  await finishPersonalTranscriptReview(next, [], [prior, fresh], {
    profiles: [profile(fresh.sources[0])],
    now: minute(34),
  });
  expect((await readPersonalProfile(owner, key)).items).toMatchObject([
    { statement: horizon },
  ]);
});

it("keeps a newer cross-session correction when a transcript later re-proposes the original sentence as a new profile", async () => {
  const first = turn(0, oldRule);
  await saveInTurn(first);
  const [saved] = (await readPersonalProfile(owner, key)).items;
  if (!saved) throw new Error("Original profile was not saved");
  const repeated = turn(1, oldRule, firstSession, -35);
  await saveInTurn(repeated);
  const [reaffirmed] = (await readPersonalProfile(owner, key)).items;
  if (!reaffirmed) throw new Error("Reaffirmed profile disappeared");
  expect(reaffirmed.id).toBe(saved.id);
  const correction = turn(0, updatedRule, laterSession, -25);
  await saveInTurn(correction, reaffirmed);
  const replay = await review();
  expect(replay.sessionId).toBe(firstSession);
  await finishPersonalTranscriptReview(replay, [], [first, repeated], {
    profiles: [profile(first.sources[0]), profile(repeated.sources[0])],
    now: minute(31),
  });
  expect((await readPersonalProfile(owner, key)).items).toMatchObject([
    { id: saved.id, revision: reaffirmed.revision + 1, statement: updatedRule },
  ]);
});

it("compares source time across sessions before allowing a targeted revision, even for a previously unseen older source", async () => {
  const older = turn(0, oldRule);
  await database.insert(schema.personalMemoryCaptures).values(settled(older));
  const newer = turn(0, updatedRule, laterSession, -20);
  await saveInTurn(newer);
  const [saved] = (await readPersonalProfile(owner, key)).items;
  if (!saved) throw new Error("Expected current profile");
  const replay = await review();
  expect(replay.sessionId).toBe(firstSession);
  await finishPersonalTranscriptReview(replay, [], [older], {
    profiles: [
      {
        ...profile(older.sources[0]),
        id: saved.id,
        expectedRevision: saved.revision,
      },
    ],
    now: minute(31),
  });
  expect((await readPersonalProfile(owner, key)).items).toMatchObject([
    { id: saved.id, revision: saved.revision, statement: updatedRule },
  ]);
});

it("does not reconstruct a forgotten profile from a transcript read before the deletion", async () => {
  const first = turn(0, oldRule);
  await saveInTurn(first);
  const [saved] = (await readPersonalProfile(owner, key)).items;
  if (!saved) throw new Error("Expected a profile to forget");
  const replay = await review();
  await forgetPersonalNote(
    owner,
    key,
    { id: saved.id, expectedRevision: saved.revision },
    "forget-profile"
  );
  await finishPersonalTranscriptReview(replay, [], [first], {
    profiles: [profile(first.sources[0])],
    now: minute(31),
  });
  expect((await readPersonalProfile(owner, key)).items).toEqual([]);
  expect(await database.select().from(schema.personalNotes)).toMatchObject([
    { id: saved.id, content: null },
  ]);
  expect(await claimPersonalTranscriptReview(namespace, minute(60))).toBeNull();
});

it("retains the newest of two corrections to the same profile when both proposals cite the same target revision", async () => {
  const first = turn(0, oldRule);
  await saveInTurn(first);
  const [saved] = (await readPersonalProfile(owner, key)).items;
  if (!saved) throw new Error("Expected an original profile");
  await finishPersonalTranscriptReview(await review(), [], [first], {
    now: minute(31),
  });

  const intermediate = turn(
    0,
    "나는 분석할 때 항상 산업 보고서를 먼저 읽어.",
    laterSession,
    -30
  );
  const newest = turn(1, updatedRule, laterSession, -25);
  await database
    .insert(schema.personalMemoryCaptures)
    .values([settled(intermediate), settled(newest)]);
  const job = await review(32);
  const target = { id: saved.id, expectedRevision: saved.revision };
  const corrections = [
    { ...profile(intermediate.sources[0]), ...target },
    { ...profile(newest.sources[0]), ...target },
  ];
  await finishPersonalTranscriptReview(job, [], [intermediate, newest], {
    profiles: corrections,
    now: minute(33),
  });
  expect((await readPersonalProfile(owner, key)).items).toMatchObject([
    { id: saved.id, revision: saved.revision + 1, statement: updatedRule },
  ]);
});

it("renews an unchanged profile from a skipped turn so later processing of an older correction cannot overwrite it", async () => {
  const monday = turn(0, oldRule, firstSession, -50);
  const tuesday = turn(0, updatedRule, laterSession, -40);
  const wednesday = turn(1, oldRule, firstSession, -30);
  // Park Tuesday ahead of Monday in the idle queue so Wednesday's turn worker
  // is the only path that can have seen the reaffirmation before Tuesday's review.
  await database.insert(schema.personalMemoryCaptures).values(settled(tuesday));
  await saveInTurn(monday);
  const [saved] = (await readPersonalProfile(owner, key)).items;
  if (!saved) throw new Error("Monday's profile was not saved");
  await enqueuePersonalMemoryCapture(owner, key, wednesday);
  const job = await claimPersonalMemoryCapture();
  if (!job) throw new Error("Wednesday's capture was not claimed");
  expect([job.sessionId, job.turnId]).toEqual([firstSession, wednesday.turnId]);
  await completePersonalMemoryCapture(job, null);
  expect((await readPersonalProfile(owner, key)).items).toEqual([saved]);
  const replay = await review();
  expect(replay.sessionId).toBe(laterSession);
  await finishPersonalTranscriptReview(replay, [], [tuesday], {
    profiles: [
      {
        ...profile(tuesday.sources[0]),
        id: saved.id,
        expectedRevision: saved.revision,
      },
    ],
    now: minute(31),
  });
  expect((await readPersonalProfile(owner, key)).items).toEqual([saved]);
});

it("honors a newer reaffirmation in the same review even when the only proposal targets the older correction", async () => {
  const monday = turn(0, oldRule, firstSession, -50);
  await saveInTurn(monday);
  const [saved] = (await readPersonalProfile(owner, key)).items;
  if (!saved) throw new Error("Monday's profile was not saved");
  await finishPersonalTranscriptReview(await review(), [], [monday], {
    now: minute(31),
  });
  const tuesday = turn(0, updatedRule, laterSession, -40);
  const wednesday = turn(1, oldRule, laterSession, -30);
  await database
    .insert(schema.personalMemoryCaptures)
    .values([settled(tuesday), settled(wednesday)]);
  const replay = await review(32);
  expect(replay.freshTurns.map((row) => row.turnId)).toEqual([
    tuesday.turnId,
    wednesday.turnId,
  ]);
  await finishPersonalTranscriptReview(replay, [], [tuesday, wednesday], {
    profiles: [
      {
        ...profile(tuesday.sources[0]),
        id: saved.id,
        expectedRevision: saved.revision,
      },
    ],
    now: minute(33),
  });
  expect((await readPersonalProfile(owner, key)).items).toEqual([saved]);
});
