import { and, eq, lt } from "drizzle-orm";
import { db, telegramDebates as debates } from "@db";
import { ensureScope } from "./scope";
import { TelegramDeliveryRejected } from "./telegram-deliveries";

type Debate = typeof debates.$inferSelect;
type Address = Pick<
  Debate,
  "workspaceId" | "userId" | "topicId" | "conversationStart"
>;

const invitationHeading = "**사회자 · 듣고 계신 분께**";
export function isDebateInvitation(text: string | undefined) {
  return text?.startsWith(invitationHeading + "\n\n") ?? false;
}

function at(address: Address) {
  return and(
    eq(debates.workspaceId, address.workspaceId),
    eq(debates.userId, address.userId),
    eq(debates.topicId, address.topicId),
    eq(debates.conversationStart, address.conversationStart)
  );
}

export async function admitDebateInput(
  address: Address,
  revision: number,
  opening?: Pick<Debate, "selection" | "subject">
) {
  if (opening) await ensureScope(address);
  return db.transaction(async (tx) => {
    if (opening)
      await tx
        .insert(debates)
        .values({ ...address, ...opening, revision })
        .onConflictDoNothing();
    const [row] = await tx
      .select()
      .from(debates)
      .where(at(address))
      .for("update");
    if (!row) return undefined;
    if (
      revision < row.revision ||
      (row.closed && (opening || revision === row.revision))
    )
      return "stale" as const;
    if (row.closed) return undefined;
    if (revision > row.revision)
      await tx.update(debates).set({ revision }).where(at(address));
    return { ...row, revision };
  });
}

export async function readDebateProgress(address: Address) {
  const [row] = await db
    .select({
      round: debates.round,
      revision: debates.revision,
      closed: debates.closed,
      callId: debates.callId,
      spoken: debates.spoken,
      draftRevision: debates.draftRevision,
      remaining: debates.remaining,
    })
    .from(debates)
    .where(at(address));
  return row;
}

export async function debateRevisionIsCurrent(
  address: Address,
  revision: number
) {
  const [row] = await db
    .select({ revision: debates.revision })
    .from(debates)
    .where(
      and(
        at(address),
        eq(debates.revision, revision),
        eq(debates.closed, false)
      )
    );
  return Boolean(row);
}

// Serialize the immediate moderator introduction with an interjection or /stop.
export async function sendDebateIntroduction(
  address: Address,
  revision: number,
  text: string,
  send: () => Promise<string>
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(debates)
      .where(at(address))
      .for("update");
    if (
      !row ||
      row.revision !== revision ||
      row.closed ||
      row.round ||
      row.spoken.length
    )
      return String(revision);
    const id = await send();
    await tx
      .update(debates)
      .set({ spoken: [text] })
      .where(at(address));
    return id;
  });
}

export async function stopDebate(address: Address, messageId: number) {
  const changed = await db
    .update(debates)
    .set({ closed: true, remaining: [], revision: messageId })
    .where(
      and(
        at(address),
        eq(debates.closed, false),
        lt(debates.revision, messageId)
      )
    )
    .returning({ round: debates.round });
  return changed.length > 0;
}

export async function prepareDebateBatch(
  address: Address,
  revision: number,
  callId: string,
  draft: {
    kind: "round" | "aside" | "closing" | "unavailable";
    number?: number;
    sourceRead?: boolean;
    topic?: string;
    listenerQuestion?: string;
    lines: string[];
  }
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(debates)
      .where(at(address))
      .for("update");
    if (!row || row.revision !== revision) return undefined;
    if (row.callId === callId) return row;
    if (row.closed) return undefined;
    const interrupted = row.draftRevision !== revision;
    const last = row.spoken.at(-1);
    const waiting = !row.remaining.length && isDebateInvitation(last);
    // A duplicate tool call, retry, or automation cannot speak past an
    // invitation. Only admission of a newer listener message changes revision.
    if (waiting && !interrupted) return undefined;
    if (row.remaining.length && !interrupted) {
      // A confirmed prefix survives a failed or replayed call. Retain the
      // original receipt keys when another call resumes that same draft.
      if (
        (draft.kind === "round" && draft.number === row.round) ||
        (draft.kind === "closing" && row.ending)
      )
        return row;
      throw new Error(
        "The current round is still being delivered. Wait for its receipt before drafting another."
      );
    }
    const number = draft.number ?? row.round;
    if (draft.kind === "round") {
      if (!row.round && !draft.sourceRead)
        throw new Error(
          "Open the relevant original with web_fetch or a filing read before the opening debate round. If it is inaccessible, try another original or explain the gap with unavailable."
        );

      const next = number === row.round + 1 && !row.remaining.length;
      const revisionOfRound =
        interrupted && row.round > 0 && number === row.round;
      if (!next && !revisionOfRound)
        throw new Error(
          `Current round is ${String(row.round)}. Replace its unsent speeches after an interjection, or advance one round after delivery.`
        );
    }
    if (draft.kind === "closing" && !row.round)
      throw new Error("Deliver the opening round first.");
    if (draft.kind === "aside" && (!interrupted || !row.round))
      throw new Error(
        "Use an aside only for a listener's question during a debate."
      );
    const lines = [...draft.lines];
    if (draft.topic && number > row.round && lines[0])
      lines[0] = `**${String(number)}라운드 · ${draft.topic}**\n\n${lines[0]}`;
    // Preserve an unheard invitation across rewrites and do not repeat one
    // the listener just answered.

    if (
      draft.listenerQuestion &&
      number % 2 === 1 &&
      (number > row.round || !row.spoken.some(isDebateInvitation))
    )
      lines.push(
        `${invitationHeading}\n\n${draft.listenerQuestion}\n\n답장하거나, 다음 논점으로 넘어가려면 ‘계속’이라고 보내 주세요.`
      );
    if (draft.kind === "aside" && waiting && last) lines.push(last);
    const updated = {
      round: number,
      callId,
      draftRevision: revision,
      spoken: number > row.round ? [] : row.spoken,
      remaining: draft.kind === "aside" ? [...lines, ...row.remaining] : lines,
      ending:
        draft.kind === "closing" ||
        draft.kind === "unavailable" ||
        (draft.kind === "aside" && row.ending),
    };
    await tx.update(debates).set(updated).where(at(address));
    return { ...row, ...updated };
  });
}

export class SupersededDebate extends TelegramDeliveryRejected {}

// Admission uses the same row lock. A bubble already accepted by Telegram is
// committed to the visible prefix before the interjection snapshots that prefix.
export function sendDebateBubble(
  address: Address,
  revision: number,
  callId: string,
  remainingCount: number,
  send: (text: string) => Promise<string>
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(debates)
      .where(at(address))
      .for("update");
    const [line, ...remaining] = row?.remaining ?? [];
    if (
      !row ||
      row.closed ||
      row.revision !== revision ||
      row.callId !== callId ||
      !line ||
      remainingCount !== row.remaining.length
    )
      throw new SupersededDebate();
    const id = await send(line);
    await tx
      .update(debates)
      .set({
        remaining,
        spoken: [...row.spoken, line],
        closed: row.ending && !remaining.length,
      })
      .where(at(address));
    return id;
  });
}
