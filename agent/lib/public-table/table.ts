import { parse as parseCsv } from "csv-parse/sync";
import { parse as parseHtml, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

export const availablePublicTable = z.object({
  status: z.literal("available"),
  source: z.object({
    url: z.url(),
    retrievedAt: z.iso.datetime(),
    requestedUrl: z.url().optional(),
  }),
  tableIndex: z.int().positive(),
  title: z.string().optional(),
  rows: z.array(z.array(z.string())).min(1),
});

const maxCells = 500_000;
const maxColumns = 512;
const sizeError =
  "This table exceeds the import limit. Select a smaller complete table or source file.";

function elements(node: Node): Element[] {
  return "childNodes" in node
    ? node.childNodes.filter((child): child is Element => "tagName" in child)
    : [];
}

function tableElements(root: Node) {
  const stack = [root];
  const result: Element[] = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    if ("tagName" in node && node.tagName === "table") result.push(node);
    for (const child of elements(node).toReversed()) stack.push(child);
  }
  return result;
}

function cellText(node: Element) {
  const stack: Node[] = node.childNodes.toReversed();
  const fragments: string[] = [];
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    if (current.nodeName === "#text" && "value" in current)
      fragments.push(current.value);
    else if ("tagName" in current) {
      if (["table", "script", "style", "template"].includes(current.tagName))
        continue;
      if (["br", "p", "div"].includes(current.tagName)) fragments.push(" ");
      for (let i = current.childNodes.length - 1; i >= 0; i--) {
        const child = current.childNodes[i];
        if (child) stack.push(child);
      }
    }
  }
  return fragments.join("").replace(/\s+/gu, " ").trim();
}

function sections(table: Element) {
  // parse5 normalizes direct HTML table rows into a tbody.
  return elements(table).filter((child) =>
    ["thead", "tbody", "tfoot"].includes(child.tagName)
  );
}

function span(cell: Element, name: "rowspan" | "colspan", remaining: number) {
  const value = Number(
    cell.attrs.find(({ name: attr }) => attr === name)?.value ?? 1
  );
  if (name === "rowspan" && value === 0) return remaining;
  if (!Number.isSafeInteger(value) || value < 1) return 1;
  return value;
}

// Place a merged cell's text at its top-left anchor, preserving empty covered
// cells so numeric figures are never duplicated by row/column spanning.
function htmlRows(table: Element) {
  const rows: string[][] = [];
  let cells = 0;
  for (const group of sections(table)) {
    const groupRows = elements(group).filter(({ tagName }) => tagName === "tr");
    const occupiedThrough: number[] = [];
    for (const [r, tr] of groupRows.entries()) {
      const row: string[] = [];
      let column = 0;
      for (const cell of elements(tr).filter(
        ({ tagName }) => tagName === "td" || tagName === "th"
      )) {
        while ((occupiedThrough[column] ?? -1) >= r) column++;
        const width = span(cell, "colspan", 1);
        if (column + width > maxColumns) throw new Error(sizeError);
        const height = Math.min(
          span(cell, "rowspan", groupRows.length - r),
          groupRows.length - r
        );
        const value = cellText(cell);
        for (let offset = 0; offset < width; offset++) {
          const c = column + offset;
          if ((occupiedThrough[c] ?? -1) >= r)
            throw new Error("This HTML table contains overlapping cells.");
          row[c] = offset === 0 ? value : "";
          occupiedThrough[c] = r + height - 1;
        }
        column += width;
      }
      const last = occupiedThrough.findLastIndex((end) => end >= r);
      const length = Math.max(row.length, last + 1);
      cells += Math.max(length, 1);
      if (cells > maxCells) throw new Error(sizeError);
      rows.push(Array.from({ length }, (_, i) => row[i] ?? ""));
    }
  }
  return rows;
}

export function parsePublicTable(
  download: { url: string; contentType: string; body: string },
  selected?: number
) {
  const { url, contentType, body } = download;
  const source = { url, retrievedAt: new Date().toISOString() };
  const mime = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  let rows: string[][];
  let title: string | undefined;
  const tableIndex = selected ?? 1;
  if (
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    /^\s*<(?:!doctype\s+html|html|table)\b/iu.test(body)
  ) {
    const tables = tableElements(parseHtml(body));
    if (!tables.length)
      throw new Error("No HTML tables were found in this response.");
    if (tables.length > 1 && selected === undefined) {
      return {
        status: "choose_table" as const,
        source,
        tableCount: tables.length,
        tables: tables.slice(0, 40).map((table, i) => {
          const caption = elements(table).find((e) => e.tagName === "caption");
          const firstRow = sections(table)
            .flatMap(elements)
            .find((e) => e.tagName === "tr");
          return {
            tableIndex: i + 1,
            caption: caption ? cellText(caption).slice(0, 160) : "",
            firstRow: firstRow
              ? elements(firstRow)
                  .slice(0, 8)
                  .map((c) => cellText(c).slice(0, 80))
              : [],
          };
        }),
      };
    }
    const table = tables[tableIndex - 1];
    if (!table) throw new Error("No HTML table has that index.");
    const caption = elements(table).find((e) => e.tagName === "caption");
    if (caption) title = cellText(caption).slice(0, 200);
    rows = htmlRows(table);
  } else {
    const csvType = [
      "text/csv",
      "application/csv",
      "application/vnd.ms-excel",
    ].includes(mime);
    if (
      !csvType &&
      !new URL(url).pathname.toLowerCase().endsWith(".csv") &&
      !(mime === "text/plain" && body.split(/\r?\n/u, 1)[0]?.includes(","))
    ) {
      throw new Error("Expected a public CSV file or HTML table.");
    }
    if (tableIndex !== 1) throw new Error("A CSV file has one table.");
    rows = parseDelimitedRows(body);
  }
  if (!rows.some((row) => row.length > 0))
    throw new Error("The selected table is empty.");
  if (Buffer.byteLength(JSON.stringify(rows)) > 8 * 1024 * 1024)
    throw new Error(sizeError);
  return {
    status: "available" as const,
    source,
    tableIndex,
    ...(title && { title }),
    rows,
  };
}

export function parseDelimitedRows(body: string, delimiter = ",") {
  let cells = 0;
  const rows: string[][] = parseCsv(body, {
    delimiter,
    bom: true,
    relax_column_count: true,
    on_record(row: string[]) {
      cells += Math.max(row.length, 1);
      if (cells > maxCells || row.length > maxColumns)
        throw new Error(sizeError);
      return row;
    },
  });
  return rows;
}
