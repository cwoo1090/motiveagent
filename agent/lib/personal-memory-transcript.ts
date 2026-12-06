import {
  calls,
  type SessionView,
  deliveries,
  emptySessionView,
  foldEvents,
  turn,
} from "eve/events";
import { z } from "zod";
import type { SessionStreamEvent } from "eve/client";
import { sessions } from "eve/server";
import {
  committedCallValues,
  conversationTurnSnapshot,
} from "./conversation-archive";
import {
  readConversationTurns,
  storeConversationTurns,
} from "@db/services/conversation-turns";
import { isSessionOwned } from "@db/services/sessions";
import {
  listRecentPersonalTranscriptTurns,
  personalTranscriptSearchPageSize,
} from "@db/services/personal-transcript-reviews";
import type { AccessScope } from "@shared/identity/access-scope";
import type {
  ArchivedConversationTurn,
  MemoryTranscriptTurn,
} from "@shared/personal-memory/transcript";

const expiredStream = z.union([
  z.object({ code: z.enum(["session_expired", "stream-expired"]) }),
  z.object({ status: z.literal(410) }),
  z.object({ statusCode: z.literal(410) }),
]);
const linesPerPage = 256;
const searchContextTurns = 12;
type TranscriptOrigin = Pick<MemoryTranscriptTurn, "turnId" | "turnSequence">;

// Callers supply only capture origins authorized for this workspace member.
// Locate their complete turns and original admissions, even when the selected
// batch is historical. Each page is read once; unrelated turns are discarded.
async function readTurnEvents(
  sessionId: string,
  origins: readonly TranscriptOrigin[],
  signal: AbortSignal
) {
  const reader = sessions.attach(sessionId);
  const requested = new Map(
    origins.map((origin) => [origin.turnId, origin.turnSequence])
  );
  const numericIds = origins.every(
    (origin) => origin.turnId === `turn_${String(origin.turnSequence)}`
  );
  let latestSettlement = -1;
  let readBeginning = false;
  const retained: SessionStreamEvent[][] = [];
  const started = new Set<string>();
  const active = new Set<string>();
  const neededAdmissions = new Map<string, string>();
  const consumed = new Map<string, Set<string>>();
  let before: number | undefined;
  do {
    signal.throwIfAborted();
    const page: SessionStreamEvent[] = [];
    const from =
      before === undefined ? -linesPerPage : Math.max(0, before - linesPerPage);
    // Earlier page coordinates are based on the preceding page's first recorded line.
    // oxlint-disable-next-line eslint/no-await-in-loop
    for await (const event of reader.stream({
      startIndex: from,
      follow: false,
      signal,
    })) {
      if (before !== undefined && event.meta.position.line >= before) break;
      page.push(event);
    }
    before = page[0]?.meta.position.line;
    if (from === 0 || before === 0) readBeginning = true;
    if (!page.length) break;
    // Eve commits several facts per line. The public projector stops at an
    // incomplete line, so keep every fact when any fact in its commit is needed.
    const lines = Map.groupBy(page, (event) => event.meta.position.line);
    for (const line of [...lines.values()].toReversed()) {
      let keep = active.size > 0;
      for (const event of line.toReversed()) {
        if (event.type === "turn.settled") {
          const id = event.data.turnId;
          const index = requested.get(id);
          if (index !== undefined) {
            active.add(id);
            keep = true;
          }
          // Eve v27 assigns turn_N from its turn sequence. A later committed
          // turn proves an older missing origin is historical, even if an
          // entire historical batch predates the surviving stream.
          const sequence =
            index ??
            (numericIds && /^turn_(\d+)$/u.test(id) ? Number(id.slice(5)) : -1);
          if (
            event.data.outcome === "completed" &&
            Number.isSafeInteger(sequence)
          )
            latestSettlement = Math.max(latestSettlement, sequence);
        }
        if (event.type === "delivery.admitted") {
          if (neededAdmissions.delete(event.data.deliveryId)) keep = true;
          continue;
        }
        if (
          event.type === "delivery.consumed" &&
          requested.has(event.data.turnId)
        ) {
          keep = true;
          neededAdmissions.set(event.data.deliveryId, event.data.turnId);
          const ids = consumed.get(event.data.turnId) ?? new Set<string>();
          ids.add(event.data.deliveryId);
          consumed.set(event.data.turnId, ids);
        }
        if (event.type === "turn.started" && active.delete(event.data.turnId)) {
          started.add(event.data.turnId);
        }
      }
      const first = line[0];
      if (
        keep &&
        first?.type !== "content.delta" &&
        first?.type !== "call.input" &&
        first?.type !== "call.progress"
      )
        retained.push(line);
    }
    if (
      started.size === requested.size &&
      consumed.size === requested.size &&
      !neededAdmissions.size
    )
      break;
  } while (before !== undefined && before > 0);
  const missingAdmissions = new Set(neededAdmissions.values());
  const available = new Set(
    [...started].filter((id) => consumed.has(id) && !missingAdmissions.has(id))
  );
  const unavailable = origins.filter(({ turnId }) => !available.has(turnId));
  // A partial read, a missing latest turn, or a missing whole stream may
  // become available on retry. Only skip gaps demonstrably behind the tail.
  if (
    unavailable.some(
      ({ turnSequence }) => !readBeginning || turnSequence >= latestSettlement
    )
  )
    throw new Error("Selected transcript or original delivery is unavailable.");
  const events = retained.toReversed().flat();
  const view = foldEvents(emptySessionView(), events);
  for (const id of available) {
    const reconstructed = new Set(
      deliveries(view, { turnId: id })
        .filter((d) => d.source && d.parts)
        .map((d) => d.deliveryId)
    );
    if (
      !turn(view, id)?.outcome ||
      [...(consumed.get(id) ?? [])].some(
        (deliveryId) => !reconstructed.has(deliveryId)
      )
    )
      throw new Error("The recorded turn could not be reconstructed.");
  }
  return { view, available, values: committedCallValues(events) };
}

// Capture on settlement, independent of whether a turn warranted a note or a dream.
export async function archiveConversationTurn(
  scope: AccessScope,
  sessionId: string,
  origin: TranscriptOrigin,
  view: SessionView,
  signal: AbortSignal
) {
  const hasReferences = calls(view, {
    kind: "tool",
    turnId: origin.turnId,
  }).some(
    (c) =>
      Boolean(c.inputRef && !c.inputRef.withheld) ||
      Boolean(c.outputRef && !c.outputRef.withheld)
  );
  const values = hasReferences
    ? (await readTurnEvents(sessionId, [origin], signal)).values
    : undefined;
  const transcript = conversationTurnSnapshot(
    view,
    scope,
    sessionId,
    origin.turnId,
    values
  );
  if (transcript)
    await storeConversationTurns(scope, sessionId, [{ ...origin, transcript }]);
}

function forMemory(
  origin: TranscriptOrigin,
  transcript: ArchivedConversationTurn
): MemoryTranscriptTurn[] {
  if (!transcript.reviewable) return [];
  const toolCalls = transcript.toolCalls.filter(
    (c) =>
      c.name !== "send_message" &&
      c.name !== "send-immediate-answer" &&
      !c.name.startsWith("notes__")
  );
  return [
    {
      ...origin,
      users: transcript.users,
      answer: transcript.answers.join("\n\n"),
      ...(toolCalls.length && { toolCalls }),
    },
  ];
}

export async function readMemoryTranscript(
  scope: AccessScope,
  sessionId: string,
  turns: readonly TranscriptOrigin[],
  signal: AbortSignal
): Promise<MemoryTranscriptTurn[]> {
  if (!turns.length) return [];
  signal.throwIfAborted();
  if (!(await isSessionOwned(scope, sessionId))) {
    throw new Error("Selected conversation is unavailable for this workspace.");
  }
  const stored = await readConversationTurns(
    scope,
    sessionId,
    turns.map((t) => t.turnId)
  );
  const byTurn = new Map(stored.map((row) => [row.turnId, row]));
  const missing = turns.filter((t) => !byTurn.has(t.turnId));
  if (missing.length) {
    // Upgrade pre-archive turns from the original stream while it is still readable.
    let live: Awaited<ReturnType<typeof readTurnEvents>> | undefined;
    try {
      live = await readTurnEvents(sessionId, missing, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!expiredStream.safeParse(error).success) throw error;
    }
    const recovered = missing.flatMap((origin) => {
      if (!live?.available.has(origin.turnId)) return [];
      const { view, values } = live;
      const transcript = conversationTurnSnapshot(
        view,
        scope,
        sessionId,
        origin.turnId,
        values
      );
      return transcript
        ? [
            {
              turnId: origin.turnId,
              turnSequence: origin.turnSequence,
              transcript,
            },
          ]
        : [];
    });
    await storeConversationTurns(scope, sessionId, recovered);
    for (const row of recovered) byTurn.set(row.turnId, row);
  }
  signal.throwIfAborted();
  return turns
    .toSorted((a, b) => a.turnSequence - b.turnSequence)
    .flatMap((origin) => {
      const row = byTurn.get(origin.turnId);
      return row?.turnSequence === origin.turnSequence
        ? forMemory(origin, row.transcript)
        : [];
    });
}

function normalizeHistoryText(value: string) {
  return value.normalize("NFKC").toLowerCase();
}

export async function searchPersonalTranscript(
  scope: AccessScope,
  scopeKey: string,
  currentSessionId: string,
  query: string,
  signal: AbortSignal,
  before?: number
) {
  const telegram = scope.userId.startsWith("telegram:");
  const term = normalizeHistoryText(query);
  const candidates = await listRecentPersonalTranscriptTurns(
    scope,
    scopeKey,
    currentSessionId,
    before
  );
  const batches = [
    ...Map.groupBy(candidates, ({ sessionId }) => sessionId),
  ].slice(0, 4);
  const readSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const transcripts = await Promise.allSettled(
    batches.map(async ([sessionId, turns]) => ({
      sessionId,
      turns: await readMemoryTranscript(
        scope,
        sessionId,
        telegram ? turns : turns.slice(0, searchContextTurns),
        readSignal
      ),
    }))
  );
  signal.throwIfAborted();
  if (
    !transcripts.some(
      (result) => result.status === "fulfilled" && result.value.turns.length
    )
  )
    return null;

  // A memory edit or withdrawal may have fenced these turns during the read.
  const current = await listRecentPersonalTranscriptTurns(
    scope,
    scopeKey,
    currentSessionId,
    before
  );
  const eligible = new Set(
    current.map(({ sessionId, turnId }) => JSON.stringify([sessionId, turnId]))
  );
  signal.throwIfAborted();
  for (const result of transcripts) {
    if (result.status === "rejected") continue;
    const { sessionId, turns } = result.value;
    const allowed = turns.filter(({ turnId }) =>
      eligible.has(JSON.stringify([sessionId, turnId]))
    );
    const match = allowed.findLastIndex(({ users }) =>
      users.some(({ text }) => normalizeHistoryText(text).includes(term))
    );
    const location = allowed[match];
    if (!location) continue;
    const start = Math.max(
      0,
      Math.min(match - 4, allowed.length - searchContextTurns)
    );
    const older =
      telegram &&
      location.turnSequence > 0 &&
      (current.length === personalTranscriptSearchPageSize ||
        current.some(
          ({ turnSequence }) => turnSequence < location.turnSequence
        ));
    return {
      sessionId,
      ...(older && { nextBefore: location.turnSequence }),
      turns: allowed
        .slice(start, start + searchContextTurns)
        .map(({ turnId, users }) => ({
          turnId,
          userMessages: users.map(({ observedAt, text }) => ({
            observedAt,
            text: text.slice(0, Math.floor(1_800 / users.length)),
          })),
        })),
    };
  }
  // Keep eleven turns of overlap so a match at the boundary can still show its follow-up.
  const nextBefore =
    telegram && current.length === personalTranscriptSearchPageSize
      ? current.at(-searchContextTurns)?.turnSequence
      : undefined;
  return nextBefore === undefined ? null : { nextBefore, turns: [] };
}
