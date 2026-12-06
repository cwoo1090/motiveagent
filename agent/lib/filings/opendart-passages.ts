import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { boundedSourcePassage } from "@agent/lib/evidence-boundary";
import { selectQuestionPassages } from "@agent/lib/question-passages";
import { filingPassageGap } from "./passage-runs";

type Node = DefaultTreeAdapterTypes.Node;
const blockCap = 1_400;
const resultCap = 4;
const compact = (value: string) => value.replace(/\s+/gu, " ").trim();
const unit = /(?:단위\s*[:：]|금액단위|unit\s*[:：])/iu;
const heading = /^(?:h[1-6]|cover-title|document-name|company-name)$/u;
const sections = /^section(?:-\d+)?$/u;
const primary =
  /계약상대|계약상대방|계약금액|계약기간|정정항목|영업이익|매출액|사업의\s*개요|재무상태표|포괄손익계산서/u;
const ignore = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "svg",
  "iframe",
  "summary",
]);
const stop = new Set([
  "알려줘",
  "보여줘",
  "확인",
  "찾아줘",
  "공시",
  "대한",
  "비교",
  "보고서",
  "with",
  "what",
  "show",
  "please",
]);

function visitText(
  node: Node,
  onText: (text: string) => void,
  onTable?: (table: DefaultTreeAdapterTypes.Element) => void
) {
  if ("value" in node) {
    onText(node.value);
    return;
  }
  if (!("childNodes" in node)) return;
  if ("tagName" in node) {
    if (ignore.has(node.tagName)) return;
    if (node.tagName === "br") {
      onText(" ");
      return;
    }
    if (node.tagName === "table" && onTable) {
      onTable(node);
      return;
    }
  }
  for (const child of node.childNodes) visitText(child, onText, onTable);
}

function textOf(node: Node) {
  let text = "";
  visitText(node, (part) => {
    text += part;
  });
  return text;
}

// Some original filings use ordinary TD cells for every row, including the
// labels identifying the previous/revised values or the reporting periods.
function unmarkedColumnHeaders(cells: readonly string[]) {
  const [stub, ...columns] = cells.map((text) =>
    text.replace(/\s+/gu, "").toLowerCase()
  );
  if (columns.length < 2) return false;
  const before = columns.find((text) =>
    /^(?:정정|변경|개정|수정)전$/u.test(text)
  );
  if (before && columns.includes(before.replace(/전$/u, "후"))) return true;
  if (columns.includes("before") && columns.includes("after")) return true;
  return (
    /^(?:구분|기간|항목|period|category)?$/u.test(stub ?? "") &&
    columns.every((text) =>
      /^(?:(?:19|20)\d{2}(?:년(?:도)?|(?:[-./]\d{1,2}){0,2}\.?)|(?:당|전)(?:기|분기|반기)(?:말|초)?|\d{1,2}(?:개월|분기)|누적|fy\d{4})$/iu.test(
        text
      )
    )
  );
}

function pieces(text: string, max: number) {
  const result: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + max);
    if (end < text.length) {
      const gap = text.lastIndexOf(" ", end);
      if (gap - start >= max / 2) end = gap;
    }
    const part = boundedSourcePassage(text, start, end);
    if (part.text) result.push(part.text);
    start = part.text ? part.end : end;
    if (text[start] === " ") start++;
  }
  return result;
}

interface Section {
  title: string;
  caption: string;
}

export function dartDocumentBlocks(original: string) {
  // DART DSD's TU (unit value) and TE (enumerated value) are table cells.
  // HTML tree construction otherwise moves their contents outside the table.
  const isDsd = /<DOCUMENT[\s>]/iu.test(original.slice(0, 2_048));
  const markup = isDsd
    ? original
        .replace(/<(\/?)(?:TU|TE)(?=[\s>])/gu, "<$1td")
        .replace(/<(\/?)TITLE(?=[\s>])/gu, "<$1h4")
        .replace(/&cr;/gu, " ")
    : original;
  const root = parse(markup);
  const blocks = new Set<string>();
  let chars = 0;
  let truncated = false;

  function add(content: string, context: string[] = []) {
    const text = compact(content);
    if (!text) return;
    const contextText = [
      ...new Set(context.map(compact).filter((s) => s && s !== text)),
    ].join("\n");
    const prefix = boundedSourcePassage(contextText, 0, 400).text;
    for (const part of pieces(text, blockCap - prefix.length - 1)) {
      const value = prefix ? `${prefix}\n${part}` : part;
      if (!blocks.has(value)) {
        if (chars + value.length > 8_000_000 || blocks.size >= 32_000) {
          truncated = true;
          return;
        }
        blocks.add(value);
        chars += value.length;
      }
    }
  }

  function table(
    node: DefaultTreeAdapterTypes.Element,
    section: Section,
    ancestry: string[] = []
  ) {
    type LayoutPart = { column: number; width: number } & (
      | { text: string }
      | { table: DefaultTreeAdapterTypes.Element }
    );
    const rows: {
      cells: string[];
      header: boolean;
      group?: string;
      layout?: LayoutPart[];
    }[] = [];
    const spans = new Map<number, { text: string; remaining: number }>();
    const captionNode = node.childNodes.find(
      (child) => "tagName" in child && child.tagName === "caption"
    );
    const tableCaption = captionNode ? compact(textOf(captionNode)) : "";
    function visit(current: Node, inHead: boolean): boolean {
      if (!("childNodes" in current)) return true;
      if ("tagName" in current) {
        if (current !== node && current.tagName === "table") return true;
        if (current.tagName === "tr") {
          const cells = current.childNodes.filter(
            (cell): cell is DefaultTreeAdapterTypes.Element =>
              "tagName" in cell &&
              (cell.tagName === "td" || cell.tagName === "th")
          );
          if (!cells.length) return true;
          const header =
            inHead ||
            cells.every((cell) => {
              const scope = cell.attrs.find(
                (attr) => attr.name === "scope"
              )?.value;
              return (
                scope === "col" ||
                scope === "colgroup" ||
                cell.attrs.some(
                  (attr) =>
                    attr.name === "role" && attr.value === "columnheader"
                ) ||
                (cell.tagName === "th" &&
                  scope !== "row" &&
                  scope !== "rowgroup")
              );
            });
          const grid: string[] = [];
          const layout: LayoutPart[] = [];
          for (const [column, carried] of spans) {
            grid[column] = carried.text;
            if (--carried.remaining === 0) spans.delete(column);
          }
          let index = 0;
          for (const cell of cells) {
            while (grid[index] !== undefined) index++;
            const width = Number(
              cell.attrs.find((a) => a.name === "colspan")?.value ?? 1
            );
            const height = Number(
              cell.attrs.find((a) => a.name === "rowspan")?.value ?? 1
            );
            if (
              !Number.isSafeInteger(width) ||
              !Number.isSafeInteger(height) ||
              width < 1 ||
              height < 1 ||
              index + width > 96
            ) {
              return false;
            }
            let run = "";
            visitText(
              cell,
              (part) => {
                run += part;
              },
              (inner) => {
                layout.push(
                  { text: run, column: index, width },
                  { table: inner, column: index, width }
                );
                run = "";
              }
            );
            layout.push({ text: run, column: index, width });
            const text = compact(run);
            for (let offset = 0; offset < width; offset++) {
              const label = header || !offset ? text : "";
              const position = index + offset;
              if (grid[position] !== undefined) {
                return false;
              }
              grid[position] = label;
              if (height > 1)
                spans.set(position, { text: label, remaining: height - 1 });
            }
            index += width;
          }
          rows.push({
            cells: grid,
            header,
            // A full-width heading in a table body starts a row group, not a new set of columns.
            group:
              header &&
              !inHead &&
              cells.length === 1 &&
              grid.length > 1 &&
              grid.every((cell) => cell === grid[0])
                ? grid[0]
                : undefined,
            layout: layout.some((p) => "table" in p) ? layout : undefined,
          });
          return true;
        }
        if (current.tagName === "thead") inHead = true;
      }
      return current.childNodes.every((child) => visit(child, inHead));
    }
    if (!visit(node, false)) {
      section.caption = "";
      return;
    }
    const headerRows: string[][] = [];
    let previousWasData = false;
    let currentGroup = "";
    let caption = unit.test(tableCaption) ? "" : section.caption;
    // DART places an amount unit / period caption in a small layout table
    // immediately before the actual financial table.
    const isCaption =
      rows.length <= 8 &&
      rows.every((row) => !row.layout) &&
      rows.some((row) => unit.test(row.cells.join(" "))) &&
      !rows.some((row) =>
        row.cells.some((cell) => /^[(-]?[\d,]+(?:\.\d+)?[)%]?$/u.test(cell))
      );
    if (isCaption)
      caption = compact(rows.flatMap((row) => row.cells).join(" ")).slice(
        0,
        240
      );
    for (const { cells, header, group, layout } of rows) {
      if (truncated) return;
      if (group) {
        currentGroup = group;
        add(group, [section.title, ...ancestry, tableCaption]);
        continue;
      }
      if (layout) {
        // Layout cells may contain entire sibling tables with different
        // units and column headers. Render each child in document order.
        add(tableCaption, [section.title, ...ancestry, currentGroup]);
        const firstCellIsNested = layout.some(
          (item) => item.column === 0 && "table" in item
        );
        for (const item of layout) {
          const stub =
            item.column > 0 && !firstCellIsNested ? (cells[0] ?? "") : "";
          const columnHeaders = headerRows.flatMap((row) => {
            const labels = new Set(
              row.slice(item.column, item.column + item.width).filter(Boolean)
            );
            return labels.size === 1 ? [...labels] : [];
          });
          const location = [
            ...ancestry,
            currentGroup,
            stub,
            ...columnHeaders,
          ].filter(Boolean);
          if ("text" in item)
            add(item.text, [section.title, tableCaption, caption, ...location]);
          else
            table(item.table, { title: section.title, caption: "" }, location);
        }
        previousWasData = true;
        continue;
      }
      if (!cells.some(Boolean)) continue;
      const line = compact(cells.join(" | "));
      if (header || unmarkedColumnHeaders(cells)) {
        if (previousWasData) headerRows.length = 0;
        headerRows.push(cells);
        previousWasData = false;
      } else {
        previousWasData = true;
        if (!isCaption && unit.test(line) && line.length < 180) caption = line;
        const headers = headerRows.map((row) => row.join(" | "));
        const preamble = [
          section.title,
          ...ancestry,
          tableCaption,
          caption,
          currentGroup,
          ...headers,
        ];
        if (
          preamble.join("\n").length <= 400 &&
          preamble.join("\n").length + line.length + 1 <= blockCap
        ) {
          add(line, preamble);
        } else {
          for (const [column, value] of cells.entries()) {
            if (column && value)
              add(value, [
                section.title,
                ...ancestry,
                tableCaption,
                caption,
                currentGroup,
                cells[0] ?? "",
                ...headerRows.map((row) => row[column] ?? ""),
              ]);
          }
        }
      }
    }
    section.caption = isCaption ? caption : "";
  }

  function walk(node: Node, section: Section) {
    if (truncated || !("childNodes" in node)) return;
    if ("tagName" in node) {
      if (ignore.has(node.tagName)) return;
      if (sections.test(node.tagName)) section = { ...section, caption: "" };
      if (node.tagName === "table") {
        table(node, section);
        return;
      }
      if (heading.test(node.tagName)) {
        section.title = compact(textOf(node)).slice(0, 180);
        section.caption = "";
        add(section.title);
        return;
      }
      if (node.tagName === "p" || node.tagName === "li") {
        const body = compact(textOf(node));
        if (body) {
          section.caption = unit.test(body) && body.length < 180 ? body : "";
          add(body, [section.title]);
        }
        return;
      }
      // Some exchange documents use otherwise unstructured DIV text.
      if (
        node.tagName === "div" &&
        node.childNodes.every(
          (n) =>
            !("tagName" in n) ||
            ["a", "b", "br", "em", "i", "span", "strong"].includes(n.tagName)
        )
      ) {
        add(textOf(node), [section.title]);
        return;
      }
    }
    for (const child of node.childNodes) walk(child, section);
  }
  walk(root, { title: "", caption: "" });
  return { blocks: [...blocks], truncated };
}

function focusWords(focus: string) {
  return [
    ...new Set(
      (
        focus
          .normalize("NFKC")
          .toLowerCase()
          .match(/[\p{L}\p{N}]+/gu) ?? []
      )
        .map((w) => w.replace(/(?:에서|으로|은|는|이|가|을|를|의|와|과)$/u, ""))
        .filter((word) => word.length >= 2 && !stop.has(word))
    ),
  ].slice(0, 16);
}

interface PassageSelection {
  passages: string[];
  matched: boolean;
  coversFocus: boolean;
  truncated: boolean;
  questionMatches?: {
    question: string;
    passageIndexes: number[];
    missingTerms?: string[];
  }[];
}

// DART reports often split related quantities, their units, and qualifying
// explanations into successive rows. Keep source order and intact rendered
// rows instead of discarding all but four individual cells/rows.
type Separator = (left: string, right: string) => string;

function packRows(
  rows: readonly string[],
  width: number,
  separator: Separator
) {
  const groups: string[][] = [];
  let size = 0;
  for (const row of rows) {
    const last = groups.at(-1)?.at(-1);
    const added = (last ? separator(last, row).length : 0) + row.length;
    if (!last || size + added > width) {
      groups.push([row]);
      size = row.length;
    } else {
      groups.at(-1)?.push(row);
      size += added;
    }
  }
  return groups;
}

function balancedRowGroups(rows: readonly string[], separator: Separator) {
  if (rows.length <= resultCap) return rows.map((row) => [row]);
  const chars = rows.reduce((sum, row) => sum + row.length + 1, 0);
  const max = packRows(rows, blockCap, separator);
  if (max.length > resultCap) return max;
  // Keep pointers narrow (one table may answer several distinct questions).
  let low = Math.min(blockCap, Math.ceil(chars / resultCap));
  let high = blockCap;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (packRows(rows, mid, separator).length > resultCap) low = mid + 1;
    else high = mid;
  }
  return packRows(rows, low, separator);
}

function questionRows(blocks: readonly string[], questions: readonly string[]) {
  const original = new Map(blocks.map((text, i) => [text, i]));
  const separator: Separator = (left, right) =>
    (original.get(left) ?? -2) + 1 === original.get(right)
      ? "\n"
      : filingPassageGap;
  function render(groups: readonly string[][]) {
    return groups.map((rows) => ({
      rows,
      text: rows
        .map((row, i) => (i ? separator(rows[i - 1] ?? "", row) : "") + row)
        .join(""),
    }));
  }
  return selectQuestionPassages(
    blocks,
    questions,
    resultCap,
    blockCap,
    (rows, selected) => {
      const chars = rows.reduce((sum, row) => sum + row.length + 1, 0);
      if (chars <= resultCap * blockCap) {
        const whole = balancedRowGroups(rows, separator);
        if (whole.length <= resultCap) return render(whole);
      }
      const positions = new Map(rows.map((row, i) => [row, i]));
      const wanted = new Set(selected);
      function ordered() {
        return [...wanted].toSorted(
          (a, b) => (positions.get(a) ?? 0) - (positions.get(b) ?? 0)
        );
      }
      function include(row: string) {
        if (!wanted.has(row) && positions.has(row)) {
          wanted.add(row);
          if (packRows(ordered(), blockCap, separator).length > resultCap)
            wanted.delete(row);
        }
      }
      // Numeric alternative rows can distinguish similarly worded measures
      // with different units. Keep compact alternatives from the single-focus
      // baseline within the same budget, without copying long boilerplate.
      for (const row of selectDartPassages(blocks, questions.join(" "))
        .passages) {
        const cells = row.slice(row.lastIndexOf("\n") + 1).split("|");
        if (cells.slice(1).some((cell) => /\d/u.test(cell))) include(row);
      }
      const anchors = ordered();
      for (const distance of [1, -1, 2, -2]) {
        for (const anchor of anchors) {
          const at = positions.get(anchor);
          if (at === undefined || !anchor.includes("|")) continue;
          const neighbor = rows[at + distance];
          if (
            neighbor?.includes("|") &&
            neighbor.slice(0, neighbor.lastIndexOf("\n") + 1) ===
              anchor.slice(0, anchor.lastIndexOf("\n") + 1)
          )
            include(neighbor);
        }
      }
      return render(balancedRowGroups(ordered(), separator));
    }
  );
}

function normalizeForMatch(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

export function selectDartPassages(
  blocks: readonly string[],
  focus = "",
  questions?: readonly string[]
): PassageSelection {
  if (questions?.length) return questionRows(blocks, questions);
  const words = focusWords(focus);
  const ranked = blocks.map((text) => {
    const lines = text.split("\n");
    const line = lines.at(-1) ?? "";
    const cells = line.split("|").map(normalizeForMatch);
    const hasValue = cells.length > 1 && cells.slice(1).some(Boolean);
    const sublabel = cells[1] ?? "";
    const labels =
      cells.length > 2 &&
      /\p{L}/u.test(sublabel) &&
      !/\d/u.test(sublabel) &&
      sublabel.length <= 70
        ? cells.slice(0, 2)
        : cells.slice(0, 1);
    // A report may disclose a figure directly in prose. Its leading phrase
    // and the figure itself distinguish it from a passing mention elsewhere.
    const prose = cells.length === 1 ? (cells[0] ?? "") : "";
    const label = hasValue
      ? labels.join(" ")
      : prose.slice(0, prose.length <= 120 ? 26 : 12);
    const content = normalizeForMatch(text);
    const hits = words.filter((word) => content.includes(word));
    const labelHits = words.filter((word) => label.includes(word));
    // Headers identify what each populated column means. A focused term
    // shared by distinct columns can lead directly to the values even if
    // the caller doesn't yet know the row label.
    const columnTerms = new Set<string>();
    let pairedColumns = false;
    for (const header of lines.slice(0, -1)) {
      if (!hasValue || !header.includes("|")) continue;
      const columns = header.split("|").map(normalizeForMatch);
      const matchingColumns = new Set<string>();
      for (let i = 1; i < Math.min(columns.length, cells.length); i++) {
        const column = columns[i];
        if (!column || !cells[i]) continue;
        for (const word of words) {
          if (!column.includes(word)) continue;
          matchingColumns.add(column);
          columnTerms.add(word);
        }
      }
      if (matchingColumns.size >= 2) pairedColumns = true;
    }
    const fieldHits = columnTerms.size
      ? [...new Set([...labelHits, ...columnTerms])]
      : labelHits;
    const numeric =
      /\d/u.test(prose) || cells.slice(1).some((cell) => /\d/u.test(cell));
    return {
      text,
      hits,
      labelHits: fieldHits,
      exactLabel:
        hasValue &&
        words.length > 0 &&
        words.every((word) => label.includes(word)),
      score:
        hits.length * 4 +
        (hasValue ? 40 : 22) * labelHits.length +
        18 * columnTerms.size +
        (pairedColumns ? 36 : 0) +
        (fieldHits.length ? 8 : 0) +
        (numeric && fieldHits.length ? 3 : 0) +
        (primary.test(text) && !words.length ? 1 : 0),
    };
  });
  // On a short form a broad request may hit only its title or introduction.
  // Its adjacent rows together cost at most one normal excerpt budget. Keep
  // their original order, blank cells and units instead of returning four
  // variations of a heading that omit the values.
  if (
    words.length &&
    !ranked.some((row) => row.exactLabel) &&
    ranked.some((row) => row.hits.length) &&
    blocks.some((block) => block.includes("|")) &&
    blocks.reduce((n, row) => n + row.length + 1, 0) <= blockCap
  ) {
    const passages = balancedRowGroups(blocks, () => "\n").map((group) =>
      group.join("\n")
    );
    return {
      passages,
      matched: true,
      coversFocus: words.every((word) =>
        ranked.some((row) => row.hits.includes(word))
      ),
      truncated: false,
    };
  }
  const selected = new Set<string>();
  const covered = new Set<string>();
  const matched = !words.length || ranked.some((r) => r.hits.length > 0);
  for (let n = 0; n < resultCap; n++) {
    let best = -1,
      highest = -1;
    for (let i = 0; i < ranked.length; i++) {
      const row = ranked[i];
      if (
        !row ||
        selected.has(row.text) ||
        !row.text ||
        row.text.length > blockCap ||
        (words.length && matched && !row.hits.length)
      )
        continue;
      const score =
        row.score +
        row.labelHits.filter((word) => !covered.has(word)).length * 55 +
        row.hits.filter((word) => !covered.has(word)).length * 5;
      if (score > highest) {
        highest = score;
        best = i;
      }
    }
    const row = ranked[best];
    if (!row) break;
    selected.add(row.text);
    for (const hit of row.labelHits.length ? row.labelHits : row.hits)
      covered.add(hit);
  }
  const visible = [...selected]
    .join("\n")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "");
  return {
    passages: [...selected],
    matched,
    coversFocus: words.every((word) => visible.includes(word)),
    truncated: blocks.length > selected.size,
  };
}
