import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js";

// OpenDART returns both UTF-8 DART XML and Korean exchange documents in
// MS949. Some exchange filings wrap HTML in a file with an .xml extension.
export function decodeDartText(bytes: Uint8Array, contentType = "") {
  const header = Buffer.from(bytes.subarray(0, 1_024)).toString("ascii");
  const charset = /(?:charset|encoding)\s*=\s*["']?([\w-]+)/iu.exec(
    `${contentType} ${header}`
  )?.[1];
  // OpenDART transcodes some exchange originals to UTF-8 while leaving
  // their viewer's historic euc-kr meta tag intact. Trust a response charset
  // first; for ZIP entries prefer a valid UTF-8 payload.
  const korean =
    /^(?:euc[-_]?kr|ms949|windows[-_]?949|cp949|ks_c_5601-1987)$/iu.test(
      charset ?? ""
    );
  if (korean && /charset=/iu.test(contentType))
    return new TextDecoder("euc-kr", { fatal: true }).decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Some original DART XML archives declare UTF-8 but contain MS949
    // throughout (e.g. 20220308000798). Limit the fallback to DART's own
    // document envelope, after a strict UTF-8 decode has already failed.
    const mislabeledDart =
      !contentType &&
      /^utf-?8$/iu.test(charset ?? "") &&
      /<DOCUMENT\s[^>]*noNamespaceSchemaLocation=["']dart3\.xsd["']/u.test(
        header
      );
    if (charset && !korean && !mislabeledDart)
      throw new Error("OpenDART document has an unsupported encoding.");
    return new TextDecoder("euc-kr", { fatal: true }).decode(bytes);
  }
}

export async function readOpenDartXml(
  archive: Uint8Array,
  memberName: string,
  maxBytes: number
) {
  const reader = new ZipReader(new Uint8ArrayReader(archive), {
    useWebWorkers: false,
  });
  try {
    let selected: FileEntry | undefined;
    let count = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > 256) throw new Error("Too many archive members.");
      if (
        entry.directory ||
        entry.filename.toLowerCase() !== memberName.toLowerCase()
      )
        continue;
      if (
        selected ||
        entry.encrypted ||
        entry.uncompressedSize < 1 ||
        entry.uncompressedSize > maxBytes
      )
        throw new Error("Invalid OpenDART document member.");
      selected = entry;
    }
    if (!selected)
      throw new Error("OpenDART primary document missing from archive.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    await selected.getData(
      new WritableStream<Uint8Array>({
        write(chunk) {
          size += chunk.byteLength;
          if (size > maxBytes) throw new Error("Document exceeds size limit.");
          chunks.push(chunk);
        },
      }),
      {
        checkCrc32: true,
        useWebWorkers: false,
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (size !== selected.uncompressedSize)
      throw new Error("Incomplete OpenDART document.");
    return decodeDartText(Buffer.concat(chunks, size));
  } catch {
    throw new Error(
      "OpenDART original ZIP is invalid, incomplete, or exceeds the size limit."
    );
  } finally {
    await reader.close();
  }
}
