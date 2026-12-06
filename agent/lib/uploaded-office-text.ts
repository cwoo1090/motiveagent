import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";

const maxXmlBytes = 8 * 1024 * 1024;
const nodes = z.array(z.record(z.string(), z.unknown()));
const parser = new XMLParser({
  preserveOrder: true,
  removeNSPrefix: true,
  ignoreAttributes: false,
  trimValues: false,
  parseTagValue: false,
  processEntities: false,
});

// Read selected content parts only. Embedded files, macros, external references
// and workbook formulas are never evaluated.
async function xml(
  entry: FileEntry,
  budget: { remaining: number },
  signal: AbortSignal
) {
  if (entry.encrypted || entry.uncompressedSize > budget.remaining) {
    throw new Error("Document exceeds the extraction limit or is encrypted.");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        bytes += chunk.byteLength;
        if (bytes > entry.uncompressedSize || bytes > budget.remaining)
          throw new Error("Document exceeded its declared size.");
        chunks.push(chunk);
      },
    }),
    { checkCrc32: true, useWebWorkers: false, signal }
  );
  budget.remaining -= bytes;
  const source = Buffer.concat(chunks, bytes).toString("utf8");
  if (/<!DOCTYPE|<!ENTITY/iu.test(source))
    throw new Error("Unsupported document XML.");
  // Very dense XML can allocate far more objects than its byte size implies.
  let tags = 0;
  for (let i = source.indexOf("<"); i !== -1; i = source.indexOf("<", i + 1)) {
    if (++tags > 160_000) throw new Error("Too many document elements.");
  }
  return nodes.parse(parser.parse(source));
}

type XmlNode = z.infer<typeof nodes>[number];
function descendants(tree: XmlNode[], tag: string): XmlNode[] {
  const matches: XmlNode[] = [];
  const pending = tree.toReversed();
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    if (Object.hasOwn(node, tag)) matches.push(node);
    else
      for (const value of Object.values(node)) {
        if (!Array.isArray(value)) continue;
        for (let index = value.length - 1; index >= 0; index--) {
          const child = nodes.element.safeParse(value[index]);
          if (child.success) pending.push(child.data);
        }
      }
  }
  return matches;
}

function inner(node: XmlNode, tag: string) {
  return nodes.parse(node[tag]);
}

function text(tree: XmlNode[]) {
  return descendants(tree, "#text")
    .map((node) => String(node["#text"]))
    .join("")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

export async function officeDocumentText(
  data: Uint8Array,
  extension: string,
  signal: AbortSignal
) {
  const reader = new ZipReader(new Uint8ArrayReader(data), {
    useWebWorkers: false,
  });
  const pattern =
    extension === "docx"
      ? /^word\/document\.xml$/u
      : extension === "pptx"
        ? /^ppt\/slides\/slide\d+\.xml$/u
        : /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/u;
  const budget = { remaining: maxXmlBytes };
  try {
    const entries: FileEntry[] = [];
    let count = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > 2048) throw new Error("Too many document parts.");
      if (!entry.directory && pattern.test(entry.filename)) entries.push(entry);
    }
    entries.sort((a, b) =>
      a.filename.localeCompare(b.filename, "en", { numeric: true })
    );
    let strings: string[] = [];
    const output: string[] = [];
    let renderedBytes = 0;
    function append(line: string) {
      // A spreadsheet may reference a long shared string in many small cells.
      renderedBytes += Buffer.byteLength(line) + 1;
      if (renderedBytes > maxXmlBytes)
        throw new Error("Document text exceeds the extraction limit.");
      output.push(line);
    }
    for (const entry of entries) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- The shared XML budget is consumed one archive member at a time.
      const tree = await xml(entry, budget, signal);
      if (entry.filename === "xl/sharedStrings.xml") {
        strings = descendants(tree, "si").map((si) =>
          descendants(inner(si, "si"), "t")
            .map((t) => text(inner(t, "t")))
            .join("")
        );
      } else if (extension === "xlsx") {
        append(entry.filename);
        for (const cell of descendants(tree, "c")) {
          const attrs = z
            .object({
              "@_r": z.string().optional(),
              "@_t": z.string().optional(),
            })
            .parse(cell[":@"] ?? {});
          const value = inner(cell, "c");
          const raw = descendants(value, "v")
            .map((node) => text(inner(node, "v")))
            .join("");
          const formatted =
            attrs["@_t"] === "s" && /^\d+$/u.test(raw)
              ? strings[Number(raw)]
              : attrs["@_t"] === "inlineStr"
                ? descendants(value, "t")
                    .map((node) => text(inner(node, "t")))
                    .join("")
                : raw;
          if (formatted)
            append([attrs["@_r"], formatted].filter(Boolean).join("\t"));
        }
      } else {
        if (extension === "pptx") append(entry.filename);
        for (const paragraph of descendants(tree, "p")) {
          append(
            descendants(inner(paragraph, "p"), "t")
              .map((run) => text(inner(run, "t")))
              .join("")
          );
        }
      }
    }
    return output.join("\n").trim();
  } finally {
    await reader.close();
  }
}
