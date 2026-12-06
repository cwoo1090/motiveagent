import { createHash } from "node:crypto";
/* oxlint-disable vitest/require-mock-type-parameters -- Only file and manifest reads are mocked here. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@shared/identity/access-scope";

const firstId = "0d01e667-d128-4bb7-a248-1ae21db72f4f";
const secondId = "206c3a7e-c0b8-4317-9e34-552cff646673";
const mocks = vi.hoisted(() => ({ readFile: vi.fn(), readArtifact: vi.fn() }));

vi.mock("@db/services/browser-images", () => ({
  readReadyBrowserImageArtifact: mocks.readArtifact,
}));
vi.mock("@shared/browser/kernel", () => ({
  kernel: { browsers: { fs: { readFile: mocks.readFile } } },
}));

import { prepareImageArtifactDelivery } from "./delivery";

const scope = { userId: "user-1", workspaceId: "workspace-1" };

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const contentHash = createHash("sha256").update(png).digest("hex");
beforeEach(() => {
  vi.clearAllMocks();
  mocks.readArtifact.mockImplementation(
    async (_scope: AccessScope, id: string) =>
      id === firstId
        ? {
            byteSize: png.length,
            contentHash,
            browserSessionId: "owned-browser",
            filename: "product.png",
            id,
            mediaType: "image/png",
            storagePathname: `/tmp/openinstinct-artifact-${id}-${contentHash}`,
          }
        : undefined
  );
  mocks.readFile.mockResolvedValue(new Response(png));
});

describe("Linq image artifact delivery", () => {
  it("loads scoped artifacts, deduplicates references, and strips internal URLs", async () => {
    const markdown = [
      "Here is the product.",
      `![Product](/artifacts/${firstId})`,
      `![Product again](/artifacts/${firstId})`,
    ].join("\n\n");

    const result = await prepareImageArtifactDelivery(markdown, {
      rootSessionId: "root-session",
      scope,
    });

    expect(mocks.readArtifact).toHaveBeenCalledExactlyOnceWith(scope, firstId, {
      rootSessionId: "root-session",
      signal: undefined,
    });
    expect(result.text).toBe("Here is the product.");
    expect(result.files).toEqual([
      {
        data: Buffer.from(png),
        filename: "product.png",
        mimeType: "image/png",
      },
    ]);
    expect(result.failedArtifactIds).toEqual([]);
  });

  it("keeps successful files while reporting unavailable artifacts", async () => {
    const result = await prepareImageArtifactDelivery(
      [
        `![First](/artifacts/${firstId})`,
        `![Second](/artifacts/${secondId})`,
      ].join("\n"),
      { rootSessionId: "root-session", scope }
    );

    expect(result.files).toHaveLength(1);
    expect(result.failedArtifactIds).toEqual([secondId]);
    expect(result.text).toBe("");
  });

  it("leaves ordinary markdown untouched without storage reads", async () => {
    const markdown = "See ![external](https://example.com/product.png).";

    const result = await prepareImageArtifactDelivery(markdown, {
      rootSessionId: "root-session",
      scope,
    });

    expect(result).toEqual({
      failedArtifactIds: [],
      files: [],
      text: markdown,
    });
    expect(mocks.readArtifact).not.toHaveBeenCalled();
  });
});
