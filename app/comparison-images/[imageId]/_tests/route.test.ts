import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "../route";
import { getAuthSession } from "@db/services/auth/session";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  findComparisonImage,
  loadComparisonPng,
} from "@db/services/comparison-images";
import { renderComparisonImage } from "@db/services/comparison-image/render";
vi.mock("@db/services/auth/session", () => ({
  getAuthSession: vi.fn<typeof getAuthSession>(),
}));
vi.mock("@db/services/comparison-images", () => ({
  findComparisonImage: vi.fn<typeof findComparisonImage>(),
  loadComparisonPng: vi.fn<typeof loadComparisonPng>(),
}));
vi.mock("@db/services/comparison-image/render", () => ({
  renderComparisonImage: vi.fn<typeof renderComparisonImage>(),
}));
const id = "62061633-cf6e-4b66-9635-723e7d47d3df";
const scope = accessScopeForUser("better-auth:owner");
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const request = (key = id, query = "") =>
  GET(new Request("https://motive.test/comparison-images/" + key + query), {
    params: Promise.resolve({ imageId: key }),
  });
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getAuthSession).mockResolvedValue({
    user: {
      id: "owner",
      phoneNumber: "+12025550199",
      phoneNumberVerified: true,
    },
  });
});
it("recovers a suspended render and serves private PNG bytes", async () => {
  vi.mocked(loadComparisonPng)
    .mockResolvedValueOnce({ png: null })
    .mockResolvedValueOnce({ png: png.toString("base64") });
  const response = await request();
  expect(renderComparisonImage).toHaveBeenCalledWith(scope, id);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("private");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
});
it("resolves a large tool's receipt by its own session and returns pending while another renderer owns it", async () => {
  vi.mocked(findComparisonImage).mockResolvedValue(id);
  vi.mocked(loadComparisonPng).mockResolvedValue({ png: null });
  expect((await request("issued", "?session=chat-1&call=call-1")).status).toBe(
    202
  );
  expect(findComparisonImage).toHaveBeenCalledWith(scope, "chat-1", "call-1");
});
it("does not start work for anonymous or inaccessible images", async () => {
  vi.mocked(getAuthSession).mockResolvedValueOnce(null);
  expect((await request()).status).toBe(404);
  expect(loadComparisonPng).not.toHaveBeenCalled();
  vi.mocked(loadComparisonPng).mockResolvedValue(undefined);
  expect((await request()).status).toBe(404);
  expect(renderComparisonImage).not.toHaveBeenCalled();
});
