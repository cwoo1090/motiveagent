import { enqueueTelegramFinding } from "./telegram-finding-deliveries";
import { createHash } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import {
  chats,
  webChatPilotEnrollments as enrollments,
  webChatReviewPublications as publications,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type { ReviewContactDecision } from "@shared/personal-memory/review-contact";
import type { PersonalReviewContext } from "@shared/personal-memory/review";
import {
  hasReviewEvidence,
  type ReviewResearchResult,
} from "@shared/personal-memory/review-research";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";
import { canEnrollForReview, reviewChannel } from "./webchat-pilot";

interface PublicationInput {
  namespace: string;
  scope: AccessScope;
  scopeKey: string;
  runId: string;
  dueAt: Date;
  turn: PersonalReviewContext["turns"][number];
  researchResult: ReviewResearchResult;
}

// Called only after the final contact recheck under the workspace member lock.
// Enrollment changes use the same lock. A leave/rejoin starts a new interval.
export async function publishReviewContact(
  tx: PersonalMemoryTransaction,
  input: PublicationInput,
  decision: Extract<ReviewContactDecision, { action: "send_now" }>,
  now: Date
) {
  const { namespace, scope, scopeKey, runId, dueAt, turn, researchResult } =
    input;
  if (!canEnrollForReview(scope)) return;
  const [enrollment] = await tx
    .select({ id: enrollments.userId })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.namespace, namespace),
        eq(enrollments.workspaceId, scope.workspaceId),
        eq(enrollments.userId, scope.userId),
        lt(enrollments.enrolledAt, dueAt)
      )
    )
    .limit(1);
  if (!enrollment) return;

  const selected = researchResult.steps[decision.evidence.stepIndex];
  const source = selected?.source;
  const [origin] = turn.originMessageIds;
  // Coalesced user inputs have no unambiguous WebChat bubble to quote.
  if (
    !source ||
    turn.originMessageIds.length !== 1 ||
    !origin?.startsWith("message:") ||
    origin.length === "message:".length
  )
    return;
  const steps =
    researchResult.method === "public_research"
      ? [selected]
      : researchResult.steps.filter(
          (s) => s.source?.url === source.url && hasReviewEvidence(s)
        );
  const publicPassage =
    researchResult.method === "public_research"
      ? decision.evidence.quote
      : undefined;
  const facts = steps
    .map((s) => {
      if (s.tool === "public_source_read")
        return JSON.stringify([
          s.tool,
          s.source.url,
          publicPassage ?? s.excerpts[0],
        ]);
      return JSON.stringify([
        s.tool,
        s.input.kind,
        s.source?.corpCode,
        s.source?.fiscalYear,
        s.source?.period,
        s.input.cashMeasure,
        s.input.pricingScope?.normalize("NFKC").trim().toLowerCase() ?? null,
        s.values
          .map((v) => JSON.stringify([v.label, v.unit, v.current, v.previous]))
          .toSorted(),
      ]);
    })
    .toSorted();
  const materialKey = createHash("sha256")
    .update(JSON.stringify(facts))
    .digest("hex");
  const [published] = await tx
    .insert(publications)
    .values({
      id: runId,
      namespace,
      ...scope,
      scopeKey,
      sessionId: turn.sessionId,
      originTurnId: turn.turnId,
      originMessageId: origin.slice("message:".length) + ":user",
      originText: turn.question,
      text: decision.draft.text,
      sourceUrl: source.url,
      sourceLabel:
        "issuer" in source
          ? [source.issuer, source.periodLabel].join(" · ")
          : new URL(source.url).hostname,
      evidence: {
        baselineAnswer: researchResult.baseline.answerExcerpt,
        summary:
          researchResult.method === "public_research"
            ? decision.draft.text
            : researchResult.summary,
        limitation: researchResult.limitation,
        steps: steps.map(
          ({
            tool,
            source: filing,
            values,
            calculation,
            observation,
            excerpts,
          }) => ({
            tool,
            source: filing,
            values,
            calculation,
            observation:
              tool === "public_source_read"
                ? (publicPassage ?? excerpts[0] ?? observation)
                : observation,
          })
        ),
      },
      materialKey,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: publications.id });
  if (published)
    await enqueueTelegramFinding(
      tx,
      namespace,
      scope,
      turn.sessionId,
      "review:" + runId
    );
  if (published)
    await tx
      .update(chats)
      .set({
        updatedAt: sql`greatest(${chats.updatedAt},${now.toISOString()}::timestamptz)`,
      })
      .where(
        and(
          eq(chats.workspaceId, scope.workspaceId),
          eq(chats.sessionId, turn.sessionId),
          eq(chats.channel, reviewChannel(scope))
        )
      );
}
