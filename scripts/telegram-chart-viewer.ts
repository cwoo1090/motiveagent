import { fileURLToPath } from "node:url";
import {
  chartViewerHeaders,
  readChartViewerAsset,
  readChartViewerPage,
} from "../shared/telegram-chart/viewer-resources.ts";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readTelegramChartSnapshot } from "../shared/telegram-chart/snapshots.ts";
import { indicatorType } from "../shared/telegram-chart/indicator-requests.ts";
import { computeDefaultChartStudy } from "../shared/telegram-chart/studies.ts";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

function send(
  res: ServerResponse,
  status: number,
  mime: string,
  content: string | Buffer
) {
  res.writeHead(status, {
    "Content-Type": `${mime}; charset=utf-8`,
    "Content-Length": Buffer.byteLength(content),
  });
  return res.end(res.req.method === "HEAD" ? undefined : content);
}

async function respond(req: IncomingMessage, res: ServerResponse) {
  res.setHeaders(new Headers(chartViewerHeaders));
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return send(res, 405, "text/plain", "Method not allowed");
  }
  const path = req.url?.split("?")[0] ?? "";
  const assetMatch = /^\/(?:telegram\/)?chart-assets\/([^/]+)$/u.exec(path);
  if (assetMatch?.[1]) {
    const asset = await readChartViewerAsset(assetMatch[1], projectRoot);
    if (asset) return send(res, 200, asset.type, asset.body);
  }
  const match =
    /^\/telegram\/chart\/([^/]+)(?:\/(data)|\/studies\/([a-z_]+))?$/u.exec(
      path
    );
  const studyType = indicatorType.safeParse(match?.[3]).data;
  if (match?.[1] && (!match[3] || studyType)) {
    const snapshot = await readTelegramChartSnapshot(match[1]);
    if (snapshot) {
      if (studyType)
        return send(
          res,
          200,
          "application/json",
          JSON.stringify(computeDefaultChartStudy(snapshot, studyType))
        );
      if (match[2])
        return send(res, 200, "application/json", JSON.stringify(snapshot));
      return send(
        res,
        200,
        "text/html",
        await readChartViewerPage(projectRoot)
      );
    }
  }
  return send(res, 404, "text/plain", "차트를 찾을 수 없습니다.");
}

export function createTelegramChartViewer() {
  return createServer((req, res) => {
    void respond(req, res).catch(() =>
      send(res, 500, "text/plain", "차트를 불러올 수 없습니다.")
    );
  });
}
