import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { dartFilings, db } from "@db";

// Only read the verified public document. Matching notes and review jobs are private.
export async function readRetainedDartFiling(
  namespace: string,
  receiptId: string
) {
  const [row] = await db
    .select({
      document: dartFilings.document,
      observedAt: dartFilings.observedAt,
    })
    .from(dartFilings)
    .where(
      and(
        eq(dartFilings.namespace, namespace),
        eq(dartFilings.receiptId, receiptId),
        inArray(dartFilings.state, ["matching", "matched"]),
        isNotNull(dartFilings.digest),
        isNotNull(dartFilings.observedAt),
        isNotNull(dartFilings.document)
      )
    )
    .limit(1);
  if (!row?.document || !row.observedAt || row.document.receiptId !== receiptId)
    return null;
  return { document: row.document, retrievedAt: row.observedAt.toISOString() };
}
