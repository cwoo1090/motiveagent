import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import {
  backfillWebChatDelivery,
  refreshWebChatDelivery,
} from "@agent/lib/webchat-delivery-context";
import { env } from "@shared/environment";
import { readFilingDeliveryContext } from "@db/services/chat-findings";
import {
  claimDartFilingRead,
  failDartFilingRead,
  finishDartFilingRead,
  observeDartFeed,
} from "@db/services/dart-filings";
import {
  claimFilingReview,
  failFilingReview,
  finishFilingReview,
  matchPendingFilingNotes,
} from "@db/services/filing-reviews";
import { listDartSupplyFilings, readDartSupplyFiling } from "./dart";
import { reviewFilingForWebChat } from "./review";

async function readNextDisclosure(namespace: string) {
  const job = await claimDartFilingRead(namespace);
  if (!job) return;
  try {
    const doc = await readDartSupplyFiling(job.filing);
    await finishDartFilingRead(job, doc);
  } catch {
    console.warn("[dart-filings] public document read failed", {
      receiptId: job.filing.receiptId,
    });
    await failDartFilingRead(job);
  }
}

async function priorDelivery(
  job: NonNullable<Awaited<ReturnType<typeof claimFilingReview>>>
) {
  try {
    const context = await readFilingDeliveryContext(job);
    if (!context || context.messages.some((message) => message.related))
      return context;
    // Old notes may predate durable reply receipts. Only reopen their owned
    // source chat; a missing transcript means the note can be updated quietly.
    await backfillWebChatDelivery(
      job.namespace,
      job.scope,
      job.scopeKey,
      context.sessionId,
      context.origin.sourceId
    );
    return await readFilingDeliveryContext(job);
  } catch {
    console.warn("[dart-filings] prior WebChat delivery unavailable", {
      reviewId: job.id,
    });
    return null;
  }
}

async function reviewNextNote(namespace: string) {
  const job = await claimFilingReview(namespace);
  if (!job) return;
  try {
    const context = await priorDelivery(job);
    const { change, announcement } = await reviewFilingForWebChat(
      job,
      context,
      AbortSignal.timeout(45_000)
    );
    // A reply can become visible while the model is comparing the filing.
    // The commit also rechecks its baseline under the owner lock.
    const publish =
      context &&
      announcement &&
      (await refreshWebChatDelivery(
        job.namespace,
        job.scope,
        job.scopeKey,
        context.sessionId,
        context.origin.sourceId
      ).catch(() => false));
    await finishFilingReview(
      job,
      change,
      new Date(),
      context
        ? { context, announcement: publish ? announcement : null }
        : undefined
    );
  } catch {
    console.warn("[dart-filings] personal note review failed", {
      reviewId: job.id,
    });
    await failFilingReview(job);
  }
}

// The feed and the document/review queues have independent retries. A feed
// outage should not hold up previously verified public evidence.
export async function runDartFilingResearch() {
  if (env.MOTIVE_DART_RESEARCH !== "1") return;
  const namespace = runtimePersonalNoteNamespace();
  try {
    await observeDartFeed(namespace, await listDartSupplyFilings());
  } catch {
    console.warn("[dart-filings] official feed unavailable");
  }
  const reads = await Promise.allSettled([
    readNextDisclosure(namespace),
    readNextDisclosure(namespace),
  ]);
  // Limit each tick's private scan. The public event keeps its keyset cursor,
  // so larger workspaces continue from the last committed page next time.
  try {
    for (let page = 0; page < 8; page++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each page advances the previous transaction's cursor.
      if (!(await matchPendingFilingNotes(namespace))) break;
    }
  } catch {
    console.warn("[dart-filings] candidate matching temporarily unavailable");
  }
  const reviews = await Promise.allSettled([
    reviewNextNote(namespace),
    reviewNextNote(namespace),
  ]);
  for (const result of [...reads, ...reviews]) {
    if (result.status === "rejected") throw result.reason;
  }
}
