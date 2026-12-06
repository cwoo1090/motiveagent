import { z } from "zod";
import { readPrivateChartResource } from "@app/_lib/price-charts/resource";
import {
  chartViewerHeaders,
  readChartViewerPage,
} from "@shared/telegram-chart/viewer-resources";
import { telegramMiniAppScope } from "@app/telegram/_lib/init-data";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: RouteContext<"/telegram/chart/[chartId]/[[...resource]]">
) {
  const params = await context.params;
  if (
    !params.resource?.length &&
    z.uuidv4().safeParse(params.chartId).success
  ) {
    // The initial navigation carries launch data in the fragment. The shell
    // contains no chart content; subsequent requests present the signed data.
    const page = await readChartViewerPage();
    return new Response(
      page.replace(
        "<head>",
        '<head><script src="https://telegram.org/js/telegram-web-app.js"></script>'
      ),
      {
        headers: {
          ...chartViewerHeaders,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": chartViewerHeaders[
            "content-security-policy"
          ]
            .replace(
              "script-src 'self'",
              "script-src 'self' https://telegram.org/js/telegram-web-app.js"
            )
            .replace(
              "frame-ancestors 'self'",
              "frame-ancestors 'self' https://web.telegram.org https://*.web.telegram.org"
            ),
        },
      }
    );
  }
  return readPrivateChartResource(
    request,
    await telegramMiniAppScope(request.headers.get("x-telegram-init-data")),
    params
  );
}
