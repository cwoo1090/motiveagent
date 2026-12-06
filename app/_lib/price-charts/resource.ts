import { z } from "zod";
import { readChartHistory } from "./history";
import { chartHistoryPage } from "@shared/telegram-chart/history";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import type { AccessScope } from "@shared/identity/access-scope";
import { indicatorType } from "@shared/telegram-chart/indicator-requests";
import { computeDefaultChartStudy } from "@shared/telegram-chart/studies";
import {
  chartViewerHeaders,
  readChartViewerPage,
} from "@shared/telegram-chart/viewer-resources";

export async function readPrivateChartResource(
  request: Request,
  scope: AccessScope | null,
  { chartId, resource = [] }: { chartId: string; resource?: string[] }
) {
  const id = z.uuidv4().safeParse(chartId);
  const history = resource.length === 1 && resource[0] === "history";
  const data = resource.length === 1 && resource[0] === "data";
  const studyType =
    resource.length === 2 && resource[0] === "studies"
      ? indicatorType.safeParse(resource[1]).data
      : undefined;
  const snapshot =
    scope &&
    id.success &&
    (resource.length === 0 || data || history || studyType)
      ? await readWorkspacePriceChart(scope, id.data)
      : null;
  if (!snapshot)
    return new Response("차트를 찾을 수 없습니다.", {
      status: 404,
      headers: chartViewerHeaders,
    });
  if (history) {
    const params = new URL(request.url).searchParams;
    const cursor = z.iso
      .datetime({ offset: true })
      .safeParse(params.get("before"));
    const rawWarmup = params.get("warmup");
    const warmup = rawWarmup === null ? 0 : Number(rawWarmup);
    if (
      !cursor.success ||
      params.size !== (rawWarmup === null ? 1 : 2) ||
      (rawWarmup !== null &&
        (!/^(?:0|[1-9]\d{0,3})$/u.test(rawWarmup) || warmup > 1000)) ||
      Date.parse(cursor.data) > Date.parse(snapshot.visibleFrom)
    )
      return new Response("Invalid history cursor.", {
        status: 400,
        headers: chartViewerHeaders,
      });
    try {
      const page = await readChartHistory(
        snapshot,
        new Date(cursor.data).toISOString(),
        request.signal,
        warmup
      );
      return Response.json(chartHistoryPage.parse(page), {
        headers: chartViewerHeaders,
      });
    } catch {
      request.signal.throwIfAborted();
      return new Response("차트 과거 데이터를 불러올 수 없습니다.", {
        status: 503,
        headers: chartViewerHeaders,
      });
    }
  }
  if (data) return Response.json(snapshot, { headers: chartViewerHeaders });
  if (studyType)
    return Response.json(computeDefaultChartStudy(snapshot, studyType), {
      headers: chartViewerHeaders,
    });
  return new Response(await readChartViewerPage(), {
    headers: {
      ...chartViewerHeaders,
      "content-type": "text/html; charset=utf-8",
    },
  });
}
