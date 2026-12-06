import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { getAuthSession } from "@db/services/auth/session";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  buildChartSnapshot,
  candleSource,
} from "@shared/telegram-chart/contract";
import { authSessionFor } from "@tests/helpers/auth-session";
import { GET } from "../app/charts/[chartId]/[[...resource]]/route";

vi.mock(import("@db/services/auth/session"), () => ({
  getAuthSession: vi.fn<typeof getAuthSession>(),
}));
vi.mock(import("@db/services/price-charts"), () => ({
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(),
}));

it("serves one default study only for an authenticated owner's chart and a known indicator", async () => {
  const id = randomUUID();
  const route = (type: string) =>
    GET(new Request(`https://example.test/charts/${id}/studies/${type}`), {
      params: Promise.resolve({ chartId: id, resource: ["studies", type] }),
    });
  vi.mocked(getAuthSession).mockResolvedValue(null);
  expect((await route("sma")).status).toBe(404);
  expect(readWorkspacePriceChart).not.toHaveBeenCalled();
  vi.mocked(getAuthSession).mockResolvedValue(
    authSessionFor({
      id: "reader",
      phoneNumber: "+12025550123",
      phoneNumberVerified: true,
    })
  );
  expect((await route("unknown")).status).toBe(404);
  expect(readWorkspacePriceChart).not.toHaveBeenCalled();
  vi.mocked(readWorkspacePriceChart).mockResolvedValue(null);
  expect((await route("sma")).status).toBe(404);
  expect(readWorkspacePriceChart).toHaveBeenCalledWith(
    accessScopeForUser("better-auth:reader"),
    id
  );
  const candles = Array.from({ length: 20 }, (_, i) => ({
    at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    open: i + 1,
    high: i + 1,
    low: i + 1,
    close: i + 1,
    volume: 30,
  }));
  const at = new Date(Date.UTC(2026, 0, 1, 0, 19)).toISOString();
  vi.mocked(readWorkspacePriceChart).mockResolvedValue(
    buildChartSnapshot({
      symbol: "NVDA",
      name: "엔비디아",
      candles,
      visibleFrom: at,
      interval: "1m",
      timeZone: "America/New_York",
      unit: "USD",
      period: { kind: "latest", count: 1 },
      from: null,
      through: null,
      complete: true,
      source: candleSource,
      movingAverages: [],
    })
  );
  const response = await route("sma");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    type: "sma",
    parameters: { period: 20 },
    series: [{ points: [[0, 10.5]] }],
  });
});
