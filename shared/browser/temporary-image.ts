import { createHash } from "node:crypto";
import { z } from "zod";
import { kernel } from "./kernel";
import { readBoundedResponse } from "./image-bytes";
import { sniffBrowserImageMediaType } from "./artifact";

export function temporaryBrowserImagePath(id: string, hash: string) {
  return `/tmp/openinstinct-artifact-${z.uuid().parse(id)}-${z.hash("sha256").parse(hash)}`;
}

// The caller supplies a manifest selected for the authenticated owner.
// Never open a filesystem path supplied by the page or by the client.
export async function readTemporaryBrowserImage(
  artifact: {
    id: string;
    browserSessionId: string;
    storagePathname: string;
    contentHash: string | null;
    byteSize: number | null;
    mediaType: string | null;
  },
  signal?: AbortSignal
) {
  if (
    !artifact.contentHash ||
    artifact.storagePathname !==
      temporaryBrowserImagePath(artifact.id, artifact.contentHash)
  )
    return undefined;
  let response: Response;
  try {
    response = await kernel.browsers.fs.readFile(
      artifact.browserSessionId,
      { path: artifact.storagePathname },
      {
        signal: AbortSignal.any([
          AbortSignal.timeout(8000),
          ...(signal ? [signal] : []),
        ]),
      }
    );
  } catch (error) {
    if (
      z
        .object({ status: z.union([z.literal(404), z.literal(410)]) })
        .safeParse(error).success
    )
      return undefined;
    throw error;
  }
  const bytes = await readBoundedResponse(response);
  if (
    bytes.byteLength !== artifact.byteSize ||
    sniffBrowserImageMediaType(bytes) !== artifact.mediaType ||
    createHash("sha256").update(bytes).digest("hex") !== artifact.contentHash
  )
    return undefined;
  return bytes;
}
