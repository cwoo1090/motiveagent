import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AccessScope } from "@shared/identity/access-scope";
import { sniffBrowserImageMediaType } from "@shared/browser/artifact";
import { kernel } from "../kernel";
import { requireOwnedBrowserSession } from "../owned-browser";
import { readBoundedResponse } from "@shared/browser/image-bytes";

function previewPath(id: string) {
  return `/tmp/openinstinct-handoff-${z.uuid().parse(id)}.png`;
}

// Keep the viewport image in the originating browser until Telegram reads it.
// The temporary file shares the browser session's lifetime.
export async function captureHandoffPreview(
  browserId: string,
  signal: AbortSignal
) {
  const id = randomUUID();
  const result = await kernel.browsers.playwright.execute(
    browserId,
    {
      code: `for (const frame of page.frames()) {
        if (await frame.locator('[data-vault-secret="true"]:visible').count()) return false;
      }
      await page.screenshot({type:"png",path:${JSON.stringify(previewPath(id))}});
      return true;`,
      timeout_sec: 12,
    },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }
  );
  if (!result.success || result.result !== true)
    throw new Error("Browser preview was not captured.");
  return id;
}

export async function readHandoffPreview(
  scope: AccessScope,
  browserId: string,
  id: string,
  signal?: AbortSignal
) {
  await requireOwnedBrowserSession(scope, browserId);
  const response = await kernel.browsers.fs.readFile(
    browserId,
    { path: previewPath(id) },
    {
      signal: AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(8000),
      ]),
    }
  );
  const bytes = await readBoundedResponse(response);
  const mediaType = sniffBrowserImageMediaType(bytes);
  if (mediaType !== "image/png") throw new Error("Invalid browser preview.");
  return { bytes, mediaType, filename: "browser-preview.png" };
}
