import { hasMissingMagnitude } from "./evidence-boundary";
export { hasMissingMagnitude } from "./evidence-boundary";
import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { filingDocumentSchema } from "@agent/lib/filings/filing-evidence";
import { filingPassageRuns } from "@agent/lib/filings/passage-runs";

const searchOutput = z.object({
  status: z.literal("completed"),
  results: z.array(z.unknown()),
});
const nativeSearchOutput = z.object({
  status: z.literal("completed").optional(),
  results: z.array(z.unknown()),
});
const searchResult = z.object({ url: z.string(), excerpt: z.string() });
const nativeSearchResult = z.object({
  url: z.string(),
  highlights: z.array(z.string()),
});
const fetchedPage = z.object({
  url: z.string(),
  excerpts: z.array(z.string()),
});

const savedCalculation = z.object({
  status: z.literal("ok"),
  snapshot_id: z.uuid(),
  sources: z.array(z.object({ url: z.string(), passage: z.string() })),
});

interface Passage {
  url: string;
  passage: string;
}
type Evidence = Map<string, Passage[]>;

export function evidenceDocumentKey(source: string) {
  const url = URL.parse(source);
  if (url?.protocol !== "https:" || url.username || url.password)
    return undefined;
  // Exa Library can return a syndicated call transcript alongside issuer URLs.
  if (
    (url.hostname === "exa.ai" || url.hostname.endsWith(".exa.ai")) &&
    /^\/library(?:\/|$)/u.test(url.pathname)
  )
    return undefined;
  url.hash = "";
  return url.href;
}

export function comparisonEvidence(
  messages: ToolContext["messages"],
  verifiedSearchReads: readonly z.infer<typeof filingDocumentSchema>[] = []
) {
  const evidence: Evidence = new Map();
  function add(url: string, passages: readonly string[]) {
    const key = evidenceDocumentKey(url);
    if (!key) return;
    const entries = evidence.get(key) ?? [];
    for (const passage of passages) {
      if (passage.trim())
        entries.push({ url, passage: passage.normalize("NFC") });
    }
    if (entries.length) evidence.set(key, entries);
  }

  function addFiling(doc: z.infer<typeof filingDocumentSchema>) {
    const runs = doc.passages.flatMap(filingPassageRuns);
    add(doc.url, runs);
    if (doc.documentUrl !== doc.url) add(doc.documentUrl, runs);
  }
  // The model projection omits the task stamp. Only committed search results
  // verified for the actual comparison worker can supply a filing passage.
  for (const doc of verifiedSearchReads) addFiling(doc);

  for (const message of messages) {
    if (message.role !== "tool" && message.role !== "assistant") continue;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.output.type !== "json") continue;
      const { toolName, output } = part;
      // Authored tools return tool messages. Gateway can place its own executed
      // search result in an assistant message, before Eve normalizes history.
      if (message.role === "assistant" && toolName !== "web_search") continue;
      if (toolName === "read_filing") {
        const doc = filingDocumentSchema.safeParse(output.value);
        if (doc.success) addFiling(doc.data);
      } else if (toolName === "run_python") {
        // These passages were verified when the worker saved its inputs. The
        // script's result can contain arbitrary JSON and is never a citation.
        const saved = savedCalculation.safeParse(output.value);
        if (saved.success) {
          for (const { url, passage } of saved.data.sources)
            add(url, [passage]);
        }
      } else if (toolName === "web_fetch") {
        const page = fetchedPage.safeParse(output.value);
        if (page.success) add(page.data.url, page.data.excerpts);
      } else if (toolName === "web_search") {
        const search = nativeSearchOutput.safeParse(output.value);
        if (!search.success) continue;
        for (const item of search.data.results) {
          const source = nativeSearchResult.safeParse(item);
          if (source.success) add(source.data.url, source.data.highlights);
        }
      } else if (
        toolName === "exa_search" ||
        toolName === "openrouter_web_search"
      ) {
        const search = searchOutput.safeParse(output.value);
        if (!search.success) continue;
        for (const item of search.data.results) {
          const source = searchResult.safeParse(item);
          if (source.success) add(source.data.url, [source.data.excerpt]);
        }
      }
    }
  }
  return evidence;
}

export function matchComparisonPassage(evidence: Evidence, citation: Passage) {
  const key = evidenceDocumentKey(citation.url);
  const sources = key && evidence.get(key);
  const quote = citation.passage.trim().normalize("NFC");
  if (!sources || !/\p{L}/u.test(quote)) return undefined;
  // Copying across rendered HTML/Markdown often changes whitespace or quote
  // marks. Keep digits, signs, words and order intact in every language.
  const pattern = quote
    .split(/(\s+|["“”'‘’])/u)
    .map((token) => {
      if (/^\s/u.test(token)) return "\\s+";
      if (/^["“”]$/u.test(token)) return '["“”]';
      if (/^['‘’]$/u.test(token)) return "['‘’]";
      return RegExp.escape(token);
    })
    .join("");
  // A copied passage may start or end beside another word in scripts without
  // spaces, but it must not manufacture a smaller number out of a longer one.
  const start = /^\p{Nd}/u.test(quote)
    ? "(?<![\\p{Nd}+−-])(?<!\\p{Nd}[.,])"
    : "";
  const end = /\p{Nd}$/u.test(quote) ? "(?!\\p{Nd}|[.,]\\p{Nd})" : "";
  const match = new RegExp(start + pattern + end, "gu");
  for (const source of sources) {
    for (const candidate of source.passage.matchAll(match)) {
      const passage = candidate[0];
      const after = source.passage.slice(candidate.index + passage.length);
      if (!hasMissingMagnitude(passage, after))
        return { url: source.url, passage };
    }
  }
  return undefined;
}
