import { calls } from "eve/events";
import type { DynamicContext } from "eve/tools";
import { z } from "zod";
import { meteredSearchTools } from "@shared/chat/usage";

const searchResults = z.object({
  results: z.array(z.object({ url: z.string() })),
});
export function searchSourcesForReply(ctx: DynamicContext) {
  const urls = new Set<string>();
  if (ctx.turn) {
    for (const call of calls(ctx.view, { turnId: ctx.turn.id, kind: "tool" })) {
      if (!meteredSearchTools.has(call.name) && call.name !== "web_search")
        continue;
      for (const result of searchResults.safeParse(call.output).data?.results ??
        [])
        urls.add(result.url);
    }
  }
  return urls;
}

// Normalize common prose citations at delivery. Keep action links, standalone
// link requests, and code examples intact.
const reference = /(?:참고(?:\s*자료)?|출처|sources?|references?)\s*[:：]\s*/iu;
const url = /(?:\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s)）]+)/iu;
const citationList = url.source + "(?:\\s*[,·|]\\s*" + url.source + ")*";
const aside = new RegExp(
  "[ \\t]*[（(]" + reference.source + citationList + "[)）]",
  "giu"
);
const footer = new RegExp("^" + reference.source + citationList + "$", "iu");

const sourceLine = new RegExp("^" + citationList + "$", "iu");

function formatPart(
  text: string,
  includeSources: boolean,
  sources: ReadonlySet<string>
) {
  if (/^\s*(?:```|~~~)/mu.test(text)) return text;
  const cleaned = includeSources
    ? text
    : text
        .replace(aside, "")
        .split("\n")
        .filter((line) => {
          const trimmed = line.trim();
          if (footer.test(trimmed)) return false;
          if (!sourceLine.test(trimmed)) return true;
          const urls = trimmed.match(/https?:\/\/[^\s)）]+/giu) ?? [];
          return urls.some((link) => !sources.has(link));
        })
        .join("\n")
        .trim();
  return cleaned.replace(
    /^•[ \t]+([^:\n*]{1,55})[:：][ \t]+(.+)$/gmu,
    (_match, heading: string, detail: string) =>
      `**${heading.trim()}**  \n${detail}`
  );
}

export function formatResearchReply(
  parts: string[],
  includeSources: boolean,
  sources: ReadonlySet<string>
) {
  const formatted = parts
    .map((part) => formatPart(part, includeSources, sources))
    .filter(Boolean);
  // A link can itself be the requested deliverable.
  return formatted.length ? formatted : parts;
}
