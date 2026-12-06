import { and, eq } from "drizzle-orm";
import { db, priceCharts } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  buildChartSnapshot,
  chartSnapshot,
  type ChartSubmission,
} from "@shared/telegram-chart/contract";

export async function saveWorkspacePriceChart(
  scope: AccessScope,
  input: ChartSubmission
) {
  const [saved] = await db
    .insert(priceCharts)
    .values({
      workspaceId: scope.workspaceId,
      createdByUserId: scope.userId,
      snapshot: buildChartSnapshot(input),
    })
    .returning({ id: priceCharts.id });
  if (!saved) throw new Error("Could not save the price chart.");
  return saved.id;
}

export async function readWorkspacePriceChart(scope: AccessScope, id: string) {
  const [row] = await db
    .select({ snapshot: priceCharts.snapshot })
    .from(priceCharts)
    .where(
      and(
        eq(priceCharts.id, id),
        eq(priceCharts.workspaceId, scope.workspaceId),
        eq(priceCharts.createdByUserId, scope.userId)
      )
    )
    .limit(1);
  return row ? chartSnapshot.parse(row.snapshot) : null;
}
