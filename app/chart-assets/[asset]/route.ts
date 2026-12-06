import {
  chartViewerHeaders,
  readChartViewerAsset,
} from "@shared/telegram-chart/viewer-resources";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  context: RouteContext<"/chart-assets/[asset]">
) {
  const { asset } = await context.params;
  const file = await readChartViewerAsset(asset);
  if (!file)
    return new Response(null, { status: 404, headers: chartViewerHeaders });
  return new Response(file.body, {
    headers: {
      ...chartViewerHeaders,
      "content-type": `${file.type}; charset=utf-8`,
    },
  });
}
