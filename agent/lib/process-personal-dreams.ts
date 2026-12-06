import { reviewPersonalDream } from "@agent/lib/personal-dream";
import { reviewTranscriptMemory } from "@agent/lib/distill-personal-memory";
import { readMemoryTranscript } from "@agent/lib/personal-memory-transcript";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import {
  claimConversationArchiveBatch,
  finishConversationArchiveBatch,
  claimPersonalTranscriptReview,
  failPersonalTranscriptReview,
  finishPersonalTranscriptReview,
} from "@db/services/personal-transcript-reviews";
import {
  claimPersonalDream,
  failPersonalDream,
  finishPersonalDream,
} from "@db/services/personal-dreams";
import { env } from "@shared/environment";

async function recoverRecentConversationTurns(namespace: string) {
  const rows = await claimConversationArchiveBatch(namespace);
  const groups = Map.groupBy(rows, (row) =>
    JSON.stringify([row.scope.workspaceId, row.scope.userId, row.sessionId])
  );
  await Promise.all(
    [...groups.values()].map(async (group) => {
      const first = group[0];
      if (!first) return;
      try {
        await readMemoryTranscript(
          first.scope,
          first.sessionId,
          group.map(({ turnId, turnSequence }) => ({ turnId, turnSequence })),
          AbortSignal.timeout(30_000)
        );
        await finishConversationArchiveBatch(group.map((row) => row.id));
      } catch {
        console.warn("[conversation-archive] transcript recovery deferred", {
          sessionId: first.sessionId,
        });
      }
    })
  );
}

async function reviewNextTranscript(namespace: string) {
  const job = await claimPersonalTranscriptReview(namespace);
  if (!job) return;
  try {
    const abortSignal = AbortSignal.timeout(45_000);
    const transcript = await readMemoryTranscript(
      job.scope,
      job.sessionId,
      job.turns,
      abortSignal
    );
    const fresh = new Set(job.freshTurns.map((turn) => turn.turnId));
    const sources = transcript.flatMap((turn) =>
      fresh.has(turn.turnId) ? turn.users : []
    );
    const changes = sources.length
      ? await reviewTranscriptMemory({
          scope: job.scope,
          scopeKey: job.scopeKey,
          profilesOnly: job.profilesOnly,
          transcript,
          sources,
          abortSignal,
        })
      : { research: [], profiles: [] };
    await finishPersonalTranscriptReview(
      job,
      changes.research,
      transcript.map((turn) => ({ turnId: turn.turnId, sources: turn.users })),
      { profiles: changes.profiles }
    );
  } catch {
    console.warn("[personal-dreaming] conversation review unavailable");
    await failPersonalTranscriptReview(job);
  }
}

async function reviewNextInvestor(namespace: string) {
  const job = await claimPersonalDream(namespace);
  if (!job) return;
  try {
    const change = await reviewPersonalDream({
      scope: job.scope,
      notes: job.notes,
      connections: job.connections,
      changedNoteIds: job.changedNoteIds,
      abortSignal: AbortSignal.timeout(45_000),
    });
    await finishPersonalDream(job, change);
  } catch {
    console.warn("[personal-dreaming] background review failed");
    await failPersonalDream(job);
  }
}

export async function runPersonalDreaming() {
  if (env.MOTIVE_MEMORY_DREAMING === "0") return;
  const namespace = runtimePersonalNoteNamespace();
  // Reconcile a conversation before looking for cross-session patterns. The
  // former can produce the first note even if every turn was skipped.
  await Promise.all([
    reviewNextTranscript(namespace),
    recoverRecentConversationTurns(namespace),
  ]);
  // Two different owners can progress concurrently. The per-owner lease
  // serializes a single investor's reviews across overlapping schedule runs.
  const results = await Promise.allSettled([
    reviewNextInvestor(namespace),
    reviewNextInvestor(namespace),
  ]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
