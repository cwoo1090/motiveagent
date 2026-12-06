import { and, eq } from "drizzle-orm";
import { backtests, db } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";

function ownedBy(scope: AccessScope) {
  return and(
    eq(backtests.workspaceId, scope.workspaceId),
    eq(backtests.userId, scope.userId)
  );
}

export async function saveBacktest(
  scope: AccessScope,
  input: Pick<
    typeof backtests.$inferInsert,
    "sessionId" | "callId" | "input" | "result"
  >
) {
  const [saved] = await db
    .insert(backtests)
    .values({ ...scope, ...input })
    .onConflictDoNothing()
    .returning({ id: backtests.id, result: backtests.result });
  if (saved) return saved;
  const [prior] = await db
    .select({ id: backtests.id, result: backtests.result })
    .from(backtests)
    .where(
      and(
        ownedBy(scope),
        eq(backtests.sessionId, input.sessionId),
        eq(backtests.callId, input.callId)
      )
    );
  if (!prior) throw new Error("Backtest run could not be recorded.");
  return prior;
}

export async function readBacktest(scope: AccessScope, id: string) {
  const [run] = await db
    .select({ input: backtests.input, result: backtests.result })
    .from(backtests)
    .where(and(ownedBy(scope), eq(backtests.id, id)));
  return run;
}

export async function readBacktestResult(scope: AccessScope, id: string) {
  const [run] = await db
    .select({ result: backtests.result })
    .from(backtests)
    .where(and(ownedBy(scope), eq(backtests.id, id)));
  return run?.result;
}
