import { keySourcesSchema } from "./message-delivery";

const idealBubbleLength = 400;
const markdownFence = /^ {0,3}(?:`{3,}|~{3,})/mu;
const standaloneHeading =
  /^(?:#{1,6}[^\S\r\n]+[^\n]+|\*\*[^*\n]+\*\*|__[^_\n]+__)$/u;
const standaloneLink =
  /^(?:(?:출처|sources?)\s*:\s*)?(?:\[[^\n\]]+\]\()?https?:\/\/\S+$/iu;
const keySourceFooter =
  /\n\n\*\*(?:주요 출처|Key sources)\*\*\n\n([^\n]+(?:\n[^\n]+)?)$/u;
const legacySourceLink = /^- \[[^\n]+\]\((https?:\/\/\S+)\)$/u;
const sentenceSegmenter = new Intl.Segmenter(undefined, {
  granularity: "sentence",
});

export function markdownBullets(text: string) {
  if (!text.includes("•") || markdownFence.test(text)) return text;

  // A literal bullet is plain Markdown text, so a soft line break is collapsed.
  return text.replace(
    /^( {0,3})•[ \t]+([^\r\n]+)/gmu,
    (_line, indent: string, item: string) => {
      const marker = `${indent}- `;
      const items = item.includes("`")
        ? item
        : item.replaceAll(/[ \t]+•[ \t]+(?=\S)/gu, `\n${marker}`);
      return `${marker}${items}`;
    }
  );
}

export function keySourceUrls(sources: string[]) {
  return [...new Set(sources.map((url) => new URL(url).href))];
}

// The stored task result keeps its source block recognizable on reconnect.
export function appendKeySources(answer: string, sources: string[]) {
  return `${answer}\n\n**Key sources**\n\n${keySourceUrls(sources).join("\n")}`;
}

export function splitKeySources(text: string) {
  const footer = keySourceFooter.exec(text);
  if (footer?.[1] && footer.index > 0) {
    const sources = keySourcesSchema.safeParse(
      footer[1]
        .split("\n")
        .map((line) => legacySourceLink.exec(line)?.[1] ?? line)
    );
    if (sources.success)
      return {
        body: text.slice(0, footer.index),
        sources: keySourceUrls(sources.data),
      };
  }
  return { body: text, sources: [] };
}

export function splitFinalReply(text: string, hasAttachments = false) {
  // Leave authored line breaks, links, code, and quoted questions intact.
  if (
    text.startsWith("•") ||
    /[\r\n`[\]"“”]/u.test(text) ||
    text.includes("://")
  ) {
    return splitLongReply(text);
  }

  const question =
    !hasAttachments && /[?？]$/u.test(text)
      ? sentenceSegmenter.segment(text).containing(text.length - 1)
      : undefined;
  if (question) {
    const precedingText = text.slice(0, question.index).trimEnd();
    if (/[.。]$/u.test(precedingText)) {
      return [
        ...splitLongReply(breakPlainReplyIntoParagraphs(precedingText)),
        question.segment.trim(),
      ];
    }
  }
  return splitLongReply(breakPlainReplyIntoParagraphs(text));
}

function breakPlainReplyIntoParagraphs(text: string) {
  if (text.length < 80) return text;

  // Break at sentence boundaries and keep short openings with the next sentence.
  const paragraphs: string[] = [];
  let paragraph = "";
  for (const { segment } of sentenceSegmenter.segment(text)) {
    if (paragraph.length >= 55) {
      paragraphs.push(paragraph.trim());
      paragraph = "";
    }
    paragraph += segment;
  }
  return [...paragraphs, paragraph.trim()].join("\n\n");
}

function splitLongReply(text: string) {
  if (text.length <= idealBubbleLength || markdownFence.test(text))
    return [text];

  const paragraphs = text
    .split(/\r?\n[ \t]*\r?\n/gu)
    .map((part) => part.trim())
    .filter(Boolean);
  const bubbles: string[] = [];
  let bubble = "";
  let heading = "";
  for (const part of paragraphs) {
    if (standaloneHeading.test(part)) {
      heading += part + "\n\n";
      continue;
    }
    const paragraph = heading + part;
    heading = "";
    if (
      bubble &&
      bubble.length + paragraph.length > idealBubbleLength &&
      !standaloneLink.test(paragraph) &&
      bubbles.length < 4
    ) {
      bubbles.push(bubble);
      bubble = paragraph;
    } else {
      bubble = bubble ? `${bubble}\n\n${paragraph}` : paragraph;
    }
  }
  return [...bubbles, [bubble, heading.trimEnd()].filter(Boolean).join("\n\n")];
}
