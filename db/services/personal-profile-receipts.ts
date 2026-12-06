import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  personalNotes as notes,
  personalProfileReceipts as receipts,
  personalMemoryWatermarks as marks,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { verifiedStandingStatement } from "@shared/personal-memory/profile";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import type {
  savePersonalNoteSchema,
  PersonalNoteContent,
  SessionNoteSource,
} from "@shared/personal-memory/schema";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";

type UserSource = Extract<SessionNoteSource, { kind: "user_message" }>;

function scoped(
  table: typeof notes | typeof receipts | typeof marks,
  scope: AccessScope,
  key: string
) {
  return and(
    eq(table.workspaceId, scope.workspaceId),
    eq(table.userId, scope.userId),
    eq(table.scopeKey, key)
  );
}

function hash(fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function fingerprints(source: UserSource) {
  const sentence = source.text.normalize("NFC").trim();
  return {
    sourceFingerprint: hash([source.sessionId, source.sourceId, sentence]),
    statementFingerprint: hash([sentence]),
  };
}

async function record(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  key: string,
  noteId: string,
  source: UserSource
) {
  await tx
    .insert(receipts)
    .values({
      ...scope,
      scopeKey: key,
      noteId,
      ...fingerprints(source),
      observedAt: new Date(source.observedAt),
    })
    .onConflictDoNothing();
}

// Reaffirming the existing preference changes its evidence time even when the
// model chooses skip or spends its turn recording separate research.
export async function recordProfileReaffirmations(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  key: string,
  sources: readonly SessionNoteSource[]
) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
  const candidates = sources.flatMap((source) => {
    if (
      source.kind !== "user_message" ||
      source.findingReply ||
      !mayRetainWebChatText(source.text)
    )
      return [];
    return [...segmenter.segment(source.text)].flatMap(({ segment }) => {
      const text = segment.trim();
      return text && text.length <= 320 ? [{ source, text }] : [];
    });
  });
  if (!candidates.length) return;
  const expression = sql<string>`${notes.content}->'sources'->0->>'text'`;
  const active = await tx
    .select({ id: notes.id, text: expression, cutoff: marks.explicitThrough })
    .from(notes)
    .leftJoin(marks, scoped(marks, scope, key))
    .where(
      and(
        scoped(notes, scope, key),
        sql`${notes.content}->>'kind'='profile'`,
        inArray(expression, [...new Set(candidates.map((c) => c.text))])
      )
    )
    .orderBy(desc(notes.updatedAt), notes.id);
  const rows = candidates.flatMap(({ source, text }) => {
    const note = active.find((n) => n.text === text);
    if (
      !note ||
      (note.cutoff && Date.parse(source.observedAt) <= note.cutoff.getTime()) ||
      verifiedStandingStatement(source.text, text, true) !== text
    )
      return [];
    const quoted = { ...source, text };
    return [
      {
        ...scope,
        scopeKey: key,
        noteId: note.id,
        ...fingerprints(quoted),
        observedAt: new Date(source.observedAt),
      },
    ];
  });
  if (rows.length) await tx.insert(receipts).values(rows).onConflictDoNothing();
}

// A profile note keeps just the currently valid sentence. Replacing it must
// retain the prior source locator for replay safety, including pre-upgrade notes.
export async function syncProfileReceipts(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  key: string,
  id: string,
  previous: PersonalNoteContent | null | undefined,
  next: PersonalNoteContent | null
) {
  if (next?.kind !== "profile") {
    if (previous?.kind === "profile")
      await tx
        .delete(receipts)
        .where(and(scoped(receipts, scope, key), eq(receipts.noteId, id)));
    return;
  }
  const old = previous?.kind === "profile" ? previous.sources[0] : undefined;
  const fresh = next.sources[0];
  if (old?.kind === "user_message") await record(tx, scope, key, id, old);
  if (fresh?.kind === "user_message") await record(tx, scope, key, id, fresh);
}

type Proposal = Omit<z.input<typeof savePersonalNoteSchema>, "id"> & {
  id?: string;
};

// The user evidence must be from this invocation's fresh sources. The model
// chooses a dimension/target; it cannot extend a quote or change its meaning.
export async function resolveAutomaticProfile(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  key: string,
  proposal: Proposal,
  originals: readonly SessionNoteSource[],
  newId: string
) {
  const source = proposal.sources[0];
  const original =
    source?.kind === "user_message" &&
    originals.find(
      (s) =>
        s.kind === "user_message" &&
        !s.findingReply &&
        !source.findingReply &&
        s.sessionId === source.sessionId &&
        s.sourceId === source.sourceId &&
        s.observedAt === source.observedAt &&
        s.text.includes(source.text)
    );
  if (
    proposal.kind !== "profile" ||
    !original ||
    proposal.sources.length !== 1 ||
    proposal.retainedSourceIndexes?.length ||
    (proposal.id === undefined) !== (proposal.expectedRevision === 0) ||
    !mayRetainWebChatText(original.text) ||
    verifiedStandingStatement(
      original.text,
      source.text,
      Boolean(proposal.id)
    ) !== source.text ||
    proposal.body !== source.text
  )
    throw new Error(
      "A profile requires one complete verified sentence from the current user's evidence."
    );

  const instant = new Date(source.observedAt);
  const { sourceFingerprint, statementFingerprint } = fingerprints(source);
  const [mark] = await tx
    .select({ cutoff: marks.explicitThrough })
    .from(marks)
    .where(scoped(marks, scope, key));
  if (mark?.cutoff && instant <= mark.cutoff)
    return { status: "superseded" as const };
  const [seen] = await tx
    .select({ id: receipts.noteId })
    .from(receipts)
    .where(
      and(
        scoped(receipts, scope, key),
        eq(receipts.sourceFingerprint, sourceFingerprint)
      )
    );
  if (seen) return { status: "skipped" as const };
  const live = and(
    scoped(notes, scope, key),
    sql`${notes.content}->>'kind'='profile'`
  );
  if (
    proposal.id &&
    verifiedStandingStatement(original.text, source.text) !== source.text
  ) {
    // A bare change-of-direction ("이제 … 먼저 보여줘") relies on its
    // target's scope. Only the still-current owned profile provides that basis.
    const [basis] = await tx
      .select({ id: notes.id })
      .from(notes)
      .where(
        and(
          live,
          eq(notes.id, proposal.id),
          eq(notes.revision, proposal.expectedRevision)
        )
      )
      .limit(1);
    if (!basis) return { status: "superseded" as const };
  }
  const [same] = await tx
    .select({ id: notes.id })
    .from(notes)
    .where(
      and(live, sql`${notes.content}->'sources'->0->>'text'=${source.text}`)
    )
    .orderBy(desc(notes.updatedAt), notes.id)
    .limit(1);
  if (same) {
    if (proposal.id && proposal.id !== same.id)
      return { status: "superseded" as const };
    await record(tx, scope, key, same.id, source);
    return { status: "skipped" as const };
  }
  // A previously superseded sentence may appear verbatim in multiple chats.
  // Resolve its original dimension, even if this model proposal omitted a target.
  const previous = proposal.id
    ? undefined
    : (
        await tx
          .select({ id: receipts.noteId })
          .from(receipts)
          .innerJoin(
            notes,
            and(scoped(notes, scope, key), eq(notes.id, receipts.noteId))
          )
          .where(
            and(
              scoped(receipts, scope, key),
              eq(receipts.statementFingerprint, statementFingerprint),
              live
            )
          )
          .orderBy(desc(receipts.observedAt), receipts.noteId)
          .limit(1)
      )[0];
  const id = proposal.id ?? previous?.id;
  const target = id
    ? (
        await tx
          .select({ revision: notes.revision, content: notes.content })
          .from(notes)
          .where(and(live, eq(notes.id, id)))
          .limit(1)
      )[0]
    : undefined;
  if (id && !target) return { status: "superseded" as const };
  if (id && target) {
    const [receipt] = await tx
      .select({ at: receipts.observedAt })
      .from(receipts)
      .where(and(scoped(receipts, scope, key), eq(receipts.noteId, id)))
      .orderBy(desc(receipts.observedAt))
      .limit(1);
    const active = target.content?.sources[0];
    if (
      active?.kind !== "user_message" ||
      Date.parse(active.observedAt) >= instant.getTime() ||
      (receipt && receipt.at >= instant)
    ) {
      // This observed historical statement belongs to this dimension: fence an
      // untargeted replay even if exact replacement evidence has since changed.
      await record(tx, scope, key, id, source);
      return { status: "superseded" as const };
    }
    if (proposal.id && proposal.expectedRevision !== target.revision)
      return { status: "superseded" as const };
  }
  return {
    status: "write" as const,
    id: id ?? newId,
    expectedRevision: target?.revision ?? 0,
    content: {
      kind: "profile" as const,
      title: source.text.slice(0, 160),
      body: source.text,
      sources: [source],
    },
  };
}
