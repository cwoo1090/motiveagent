import type { WebFetchToolOutput } from "eve/tools/web_fetch";
import { boundedSourcePassage } from "./evidence-boundary";
import { selectQuestionPassages } from "./question-passages";

const passageLength = 820;
const passageOverlap = 140;
const maxPassages = 3;
const queryWordsToSkip = new Set([
  "about",
  "and",
  "from",
  "latest",
  "recent",
  "the",
  "with",
  "관련",
  "먼저",
  "조사",
  "조사해줘",
  "조사해봐",
  "최근",
  "확인",
  "알려줘",
  "알려주세요",
]);

function queryWords(query: string) {
  const words =
    query
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{N}.%]*/gu) ?? [];
  return [
    ...new Set(
      words
        .map((word) => word.replace(/[.%]+$/gu, ""))
        .filter((word) => word.length > 1 && !queryWordsToSkip.has(word))
    ),
  ].slice(0, 24);
}

function sourcePassages(content: string) {
  // Short quote pages often split the value, session, and timestamp into
  // separate paragraphs. Keep that block together within the overlap budget.
  if (content.length <= passageLength + passageOverlap) {
    const text = content.trim();
    return text ? [{ start: 0, end: content.length, text }] : [];
  }

  const passages: { start: number; end: number; text: string }[] = [];
  let start = 0;
  while (start < content.length) {
    const limit = Math.min(start + passageLength, content.length);
    const lineEnd = content.lastIndexOf("\n", limit - 1) + 1;
    const end =
      limit < content.length && lineEnd > start + passageLength * 0.7
        ? lineEnd
        : limit;
    const passage = boundedSourcePassage(content, start, end);
    if (passage.text) passages.push(passage);
    if (end === content.length) break;
    const overlapStart = end - passageOverlap;
    const nextLine = content.indexOf("\n", overlapStart);
    start =
      nextLine >= overlapStart && nextLine < end - 40
        ? nextLine + 1
        : overlapStart;
  }
  return passages;
}

function pageHints(url: string) {
  try {
    const { pathname, searchParams } = new URL(url);
    const symbol = searchParams.get("code") ?? searchParams.get("symbol") ?? "";
    const pathWords = decodeURIComponent(pathname).replaceAll(/[._-]/gu, " ");
    return queryWords(`${pathWords} ${symbol}`)
      .filter((word) => /\p{L}/u.test(word) && word !== "html")
      .slice(-5);
  } catch {
    return [];
  }
}

export function webEvidence(
  output: WebFetchToolOutput & { questions?: readonly string[] },
  focus?: string
) {
  const chunks = sourcePassages(output.content);
  if (output.questions?.length) {
    const { passages, matched, questionMatches } = selectQuestionPassages(
      chunks.map(({ text }) => text),
      output.questions,
      Math.max(maxPassages, output.questions.length),
      passageLength + passageOverlap
    );
    return {
      url: output.url,
      sourceTruncated: output.truncated,
      matchedFocus: matched,
      excerpts: passages,
      questionMatches,
    };
  }
  const focusWords = queryWords(focus ?? "");
  const hints = pageHints(output.url).filter(
    (word) => !focusWords.includes(word)
  );
  const passages = chunks.map(({ start, end, text }) => {
    const links = /\]\([^\n)]+\)/gu;
    const visible = text.replaceAll(links, "]").normalize("NFKC").toLowerCase();
    return {
      start,
      end,
      text,
      visible,
      linkCount: (text.match(links) ?? []).length,
    };
  });
  const weights = new Map(
    [...focusWords, ...hints].map((word) => {
      const matches = passages.filter((passage) =>
        passage.visible.includes(word)
      ).length;
      return [word, 1 + 2 * Math.log((passages.length + 1) / (matches + 1))];
    })
  );
  const scored = passages
    .map(({ start, end, text, visible, linkCount }) => {
      const hits = focusWords.filter((word) => visible.includes(word));
      const hintHits = hints.filter((word) => visible.includes(word));
      const numericSignals = (
        visible.match(/[$€₩]\s*\d|\d(?:[.,]\d+)?%|\b\d{1,2}:\d{2}\b/gu) ?? []
      ).length;
      const focusScore = hits.reduce(
        (score, word) => score + (weights.get(word) ?? 0),
        0
      );
      const hintScore = hintHits.reduce(
        (score, word) => score + (weights.get(word) ?? 0),
        0
      );
      return {
        start,
        end,
        text,
        matches: hits.length + hintHits.length,
        focusMatches: hits.length,
        score:
          focusScore +
          hintScore * 0.65 +
          Math.min(numericSignals * 0.7, 3) -
          Math.min(linkCount * 0.4, 6),
      };
    })
    .toSorted((a, b) => b.score - a.score);

  const matchedFocus = scored.some((passage) => passage.focusMatches > 0);
  const selected: typeof scored = [];
  for (const passage of scored) {
    if (matchedFocus && !passage.focusMatches) continue;
    if (!matchedFocus && selected.length > 0 && passage.matches === 0) continue;
    if (
      selected.some(
        (other) => passage.start < other.end && other.start < passage.end
      )
    )
      continue;
    selected.push(passage);
    if (selected.length === maxPassages) break;
  }

  return {
    url: output.url,
    sourceTruncated: output.truncated,
    matchedFocus,
    excerpts: selected
      .toSorted((a, b) => a.start - b.start)
      .map(({ text }) => text),
  };
}
