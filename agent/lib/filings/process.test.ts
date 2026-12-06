import { beforeEach, expect, it, vi } from "vitest";
import { listDartSupplyFilings } from "./dart";
import { runDartFilingResearch } from "./process";
import {
  claimDartFilingRead,
  observeDartFeed,
} from "@db/services/dart-filings";
import {
  claimFilingReview,
  matchPendingFilingNotes,
} from "@db/services/filing-reviews";

const config = vi.hoisted(() => ({ MOTIVE_DART_RESEARCH: "0" }));
vi.mock("@shared/environment", () => ({ env: config }));
vi.mock("./dart");
vi.mock("./review");
vi.mock("@db/services/dart-filings");
vi.mock("@db/services/filing-reviews");

beforeEach(() => {
  vi.resetAllMocks();
  config.MOTIVE_DART_RESEARCH = "1";
  vi.mocked(listDartSupplyFilings).mockResolvedValue([]);
  vi.mocked(claimDartFilingRead).mockResolvedValue(null);
  vi.mocked(claimFilingReview).mockResolvedValue(null);
});

it("does no network, matching or model work when the DART pilot is disabled", async () => {
  config.MOTIVE_DART_RESEARCH = "0";
  await runDartFilingResearch();
  expect(listDartSupplyFilings).not.toHaveBeenCalled();
  expect(matchPendingFilingNotes).not.toHaveBeenCalled();
  expect(claimFilingReview).not.toHaveBeenCalled();
});

it("preserves the feed checkpoint on error and still drains previously accepted work", async () => {
  vi.mocked(listDartSupplyFilings).mockRejectedValue(new Error("feed offline"));
  vi.mocked(matchPendingFilingNotes).mockRejectedValue(
    new Error("page unavailable")
  );
  const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await runDartFilingResearch();
    expect(observeDartFeed).not.toHaveBeenCalled();
    expect(claimDartFilingRead).toHaveBeenCalled();
    expect(claimFilingReview).toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
