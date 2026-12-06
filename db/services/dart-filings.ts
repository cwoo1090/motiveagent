import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { dartFeedCheckpoint, dartFilings, db } from "@db";
import type {
  DartSupplyDisclosure,
  DartSupplyFiling,
} from "@shared/personal-memory/filings";

const maxAttempts = 3;
const leaseMs = 3 * 60_000;

function hasOfficialReceipt(raw: string, receiptId: string, path: string) {
  const url = URL.parse(raw);
  return (
    url?.origin === "https://dart.fss.or.kr" &&
    !url.username &&
    !url.password &&
    url.pathname === path &&
    url.searchParams.get("rcpNo") === receiptId
  );
}

export async function observeDartFeed(
  namespace: string,
  entries: readonly DartSupplyFiling[],
  now = new Date()
) {
  await db.transaction(async (tx) => {
    const [first] = await tx
      .insert(dartFeedCheckpoint)
      .values({ namespace, startedAt: now })
      .onConflictDoNothing()
      .returning({ namespace: dartFeedCheckpoint.namespace });
    const [checkpoint] = await tx
      .select()
      .from(dartFeedCheckpoint)
      .where(eq(dartFeedCheckpoint.namespace, namespace))
      .for("update");
    if (!checkpoint) throw new Error("DART feed checkpoint unavailable.");
    const floor = Math.floor(checkpoint.startedAt.getTime() / 60_000) * 60_000;
    const rows: (typeof dartFilings.$inferInsert)[] = [];
    for (const filing of entries) {
      const published = Date.parse(filing.publishedAt);
      if (
        !/^\d{14}$/u.test(filing.receiptId) ||
        !filing.issuer.trim() ||
        !filing.title.trim() ||
        !Number.isFinite(published) ||
        published > now.getTime() ||
        !hasOfficialReceipt(filing.url, filing.receiptId, "/dsaf001/main.do")
      )
        continue;
      rows.push({
        namespace,
        receiptId: filing.receiptId,
        header: filing,
        publishedAt: new Date(published),
        state: first || published < floor ? "baseline" : "pending",
        availableAt: now,
      });
    }
    if (rows.length)
      await tx.insert(dartFilings).values(rows).onConflictDoNothing();
  });
}

export async function claimDartFilingRead(namespace: string, now = new Date()) {
  return db.transaction(async (tx) => {
    await tx
      .update(dartFilings)
      .set({ state: "failed", leaseToken: null })
      .where(
        and(
          eq(dartFilings.namespace, namespace),
          eq(dartFilings.state, "pending"),
          gte(dartFilings.attempts, maxAttempts),
          lte(dartFilings.availableAt, now)
        )
      );
    const [row] = await tx
      .select({ filing: dartFilings.header })
      .from(dartFilings)
      .where(
        and(
          eq(dartFilings.namespace, namespace),
          eq(dartFilings.state, "pending"),
          lt(dartFilings.attempts, maxAttempts),
          lte(dartFilings.availableAt, now)
        )
      )
      .orderBy(asc(dartFilings.availableAt), asc(dartFilings.receiptId))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return null;
    const leaseToken = randomUUID();
    await tx
      .update(dartFilings)
      .set({
        leaseToken,
        attempts: sql`${dartFilings.attempts}+1`,
        availableAt: new Date(now.getTime() + leaseMs),
      })
      .where(
        and(
          eq(dartFilings.namespace, namespace),
          eq(dartFilings.receiptId, row.filing.receiptId)
        )
      );
    return { namespace, filing: row.filing, leaseToken };
  });
}

type ReadClaim = NonNullable<Awaited<ReturnType<typeof claimDartFilingRead>>>;
function claimed(claim: ReadClaim, now: Date) {
  return and(
    eq(dartFilings.namespace, claim.namespace),
    eq(dartFilings.receiptId, claim.filing.receiptId),
    eq(dartFilings.state, "pending"),
    eq(dartFilings.leaseToken, claim.leaseToken),
    eq(dartFilings.header, claim.filing),
    sql`${dartFilings.availableAt} > ${now.toISOString()}::timestamptz`
  );
}

export async function finishDartFilingRead(
  claim: ReadClaim,
  disclosure: DartSupplyDisclosure | null,
  now = new Date()
) {
  if (!disclosure) {
    await db
      .update(dartFilings)
      .set({ state: "skipped", leaseToken: null })
      .where(claimed(claim, now));
    return;
  }
  const header = claim.filing;
  if (
    disclosure.receiptId !== header.receiptId ||
    disclosure.title !== header.title ||
    disclosure.issuer !== header.issuer ||
    disclosure.publishedAt !== header.publishedAt ||
    disclosure.url !== header.url ||
    !hasOfficialReceipt(
      disclosure.documentUrl,
      header.receiptId,
      "/report/viewer.do"
    ) ||
    !disclosure.passages.length ||
    disclosure.passages.length > 100 ||
    disclosure.passages.some((text) => !text.trim()) ||
    disclosure.passages.reduce((total, text) => total + text.length, 0) > 64_000
  )
    throw new Error("Invalid official DART document snapshot.");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        header,
        disclosure.documentUrl,
        disclosure.counterparties,
        disclosure.passages,
      ])
    )
    .digest("hex");
  await db
    .update(dartFilings)
    .set({
      state: "matching",
      document: disclosure,
      digest,
      observedAt: now,
      leaseToken: null,
    })
    .where(claimed(claim, now));
}

export async function failDartFilingRead(claim: ReadClaim, now = new Date()) {
  await db
    .update(dartFilings)
    .set({
      state: sql`case when ${dartFilings.attempts} >= ${maxAttempts} then 'failed' else 'pending' end`,
      availableAt: new Date(now.getTime() + 60_000),
      leaseToken: null,
    })
    .where(claimed(claim, now));
}
