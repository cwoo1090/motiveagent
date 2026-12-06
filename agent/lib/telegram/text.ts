import { cjk } from "@streamdown/cjk";
import { getNodeChildren, tableToAscii } from "chat";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { markdownBullets } from "@shared/chat/reply-bubbles";

interface Entity {
  type: "text_link" | "bold" | "italic" | "code" | "pre" | "strikethrough";
  offset: number;
  length: number;
  url?: string;
}

const plainBoldPair =
  /(?<![\\*])\*\*(?!\*)(?=\S)[^*\r\n]+?(?<=\S)(?<!\\)\*\*(?!\*)/gu;
const blockedOpening = /[\p{L}\p{N}]\*\*[(（%％]$/u;
const blockedClosing = /^[)）%％]\*\*[\p{L}\p{N}]/u;
const sourceAsterisks =
  /\*|(?<!\\)&(?:ast|midast|#0{0,5}42|#[xX]0{0,4}2[aA]);/gu;
const markdownParser = unified()
  .use(remarkParse)
  .use(cjk.remarkPluginsBefore)
  .use(remarkGfm, { singleTilde: false });

export function telegramSourceLink(url: string) {
  return {
    text: url,
    entities: [{ type: "url", offset: 0, length: url.length }],
    link_preview_options: { is_disabled: false, url },
  };
}

export function telegramText(
  markdown: string,
  options?: {
    unlinkedLabel?: (url: string) => string | undefined;
  }
) {
  const source = markdownBullets(markdown);
  const root = markdownParser.parse(source);
  const entities: Entity[] = [];
  let text = "";

  function appendPlainText(value: string, raw: string) {
    const pairs = [...raw.matchAll(plainBoldPair)].filter(
      ({ 0: pair, index }) => {
        const end = index + pair.length;
        return (
          blockedOpening.test(raw.slice(Math.max(0, index - 2), index + 3)) ||
          blockedClosing.test(raw.slice(end - 3, end + 2))
        );
      }
    );
    if (!pairs.length) {
      text += value;
      return;
    }

    // Escapes, character references, and indentation can shift text offsets.
    // Align asterisks in source order so only unescaped source pairs are removed.
    const rawStars = [...raw.matchAll(sourceAsterisks)];
    const visibleStars = [...value.matchAll(/\*/gu)];
    if (rawStars.length !== visibleStars.length) {
      text += value;
      return;
    }
    const visibleOffsets = new Map(
      rawStars.map((star, i) => [star.index, visibleStars[i]?.index])
    );

    let cursor = 0;
    for (const { 0: pair, index } of pairs) {
      const open = visibleOffsets.get(index);
      const close = visibleOffsets.get(index + pair.length - 2);
      if (open === undefined || close === undefined) continue;
      text += value.slice(cursor, open);
      const bold = value.slice(open + 2, close);
      entities.push({ type: "bold", offset: text.length, length: bold.length });
      text += bold;
      cursor = close + 2;
    }
    text += value.slice(cursor);
  }

  function append(node: (typeof root.children)[number]) {
    const offset = text.length;
    let type: Entity["type"] | undefined;
    let url: string | undefined;
    switch (node.type) {
      case "text": {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        appendPlainText(
          node.value,
          start === undefined || end === undefined
            ? ""
            : source.slice(start, end)
        );
        return;
      }
      case "break":
        text += "\n";
        return;
      case "image": {
        const label = options?.unlinkedLabel?.(node.url);
        text += node.alt ?? label ?? node.url;
        if (label) return;
        if (/^https?:\/\//iu.test(node.url)) {
          type = "text_link";
          url = node.url;
        }
        break;
      }
      case "table":
        text += tableToAscii(node);
        type = "pre";
        break;
      case "list":
        for (const [i, item] of node.children.entries()) {
          if (i) {
            const previousEnd = node.children[i - 1]?.position?.end.line;
            const currentStart = item.position?.start.line;
            const hasBlankLine =
              previousEnd !== undefined &&
              currentStart !== undefined &&
              currentStart - previousEnd > 1;
            text += !node.ordered || hasBlankLine ? "\n\n" : "\n";
          }
          text += node.ordered ? `${String((node.start ?? 1) + i)}. ` : "• ";
          append(item);
        }
        return;
      case "thematicBreak":
        text += "───";
        return;
      case "link": {
        const label = options?.unlinkedLabel?.(node.url);
        const [firstChild] = node.children;
        if (
          label &&
          node.children.length === 1 &&
          firstChild?.type === "text" &&
          (firstChild.value === node.url ||
            firstChild.value === node.url.replace(/^https?:\/\//iu, ""))
        ) {
          text += label;
          return;
        }
        for (const child of node.children) append(child);
        if (!label && /^https?:\/\//iu.test(node.url)) {
          type = "text_link";
          url = node.url;
        }
        break;
      }
      default:
        if ("value" in node) text += node.value;
        else {
          const blocks = ["blockquote", "listItem"].includes(node.type);
          for (const [i, child] of getNodeChildren(node).entries()) {
            if (i && blocks) text += "\n";
            append(child);
          }
        }
        if (node.type === "strong" || node.type === "heading") type = "bold";
        if (node.type === "emphasis") type = "italic";
        if (node.type === "inlineCode") type = "code";
        if (node.type === "code") type = "pre";
        if (node.type === "delete") type = "strikethrough";
    }
    if (type && text.length > offset) {
      entities.push({
        type,
        offset,
        length: text.length - offset,
        ...(url && { url }),
      });
    }
  }
  for (const [i, node] of root.children.entries()) {
    if (i) text += "\n\n";
    append(node);
  }
  // Keep literal text for Markdown constructs without a visible AST value.
  if (!text.trim()) text = markdown;
  entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
  const chunks = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 4096, text.length);
    if (end < text.length) {
      const boundary = Math.max(
        text.lastIndexOf("\n", end - 1),
        text.lastIndexOf(" ", end - 1)
      );
      if (boundary > start) end = boundary + 1;
      else if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
    }
    const clipped = entities.flatMap((entity) => {
      const first = Math.max(entity.offset, start);
      const last = Math.min(entity.offset + entity.length, end);
      return last > first
        ? [{ ...entity, offset: first - start, length: last - first }]
        : [];
    });
    const content = text.slice(start, end);
    if (content.trim())
      chunks.push({
        text: content,
        ...(clipped.length && { entities: clipped }),
      });
    start = end;
  }
  return chunks;
}
