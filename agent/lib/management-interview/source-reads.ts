import { sessions } from "eve/server";
import { z } from "zod";
import { filingDocumentSchema } from "@agent/lib/filings/filing-evidence";
import { evidenceRefPrefix } from "@agent/lib/evidence-references";
import { interviewResearch, type InterviewEvidence } from "./evidence";
import {
  containsInterviewExcerpt,
  matchesInterviewSource,
  type InterviewCitation,
} from "./reply";

const page = z.object({ url: z.httpUrl(), content: z.string().min(1) });
const pageResearch = z.object({ pages: z.array(page) });
const filingSearch = z.object({ document: filingDocumentSchema });

export async function readInterviewSources(
  sessionId: string,
  callId: string,
  references: readonly InterviewCitation[],
  opening = false
) {
  const signal = AbortSignal.timeout(15_000);
  let childId: string | undefined;
  for await (const event of sessions.attach(sessionId).stream({
    follow: false,
    signal,
  })) {
    if (event.type === "child.sent" && event.data.callId === callId) {
      childId = event.data.sessionId;
      break;
    }
    if (
      event.type === "child.opened" &&
      event.data.name === "management-interview" &&
      "callId" in event.data.owner &&
      event.data.owner.callId === callId
    ) {
      childId = event.data.sessionId;
      break;
    }
  }
  if (!childId) return { reads: [], evidence: [] };

  const tools = new Map<string, string>();
  const matched = new Map<string, Set<string>>();
  const evidence = new Map<string, InterviewEvidence>();
  const requestedIds = new Set(
    references.flatMap((ref) => ("evidenceId" in ref ? [ref.evidenceId] : []))
  );
  function record(url: string, passages: string[]) {
    for (const reference of references) {
      if (!("url" in reference)) continue;
      if (
        !matchesInterviewSource(reference.url, url) ||
        !passages.some((passage) =>
          containsInterviewExcerpt(passage, reference.excerpt)
        )
      )
        continue;
      const excerpts = matched.get(url) ?? new Set<string>();
      excerpts.add(reference.excerpt);
      matched.set(url, excerpts);
    }
  }
  for await (const event of sessions.attach(childId).stream({
    follow: false,
    signal,
  })) {
    if (event.type === "call.requested") {
      tools.set(event.data.callId, event.data.capability.name);
      continue;
    }
    if (event.type !== "call.settled" || event.data.outcome !== "completed")
      continue;
    const tool = tools.get(event.data.callId);
    if (tool === "web_fetch") {
      const read = page.safeParse(event.data.output).data;
      if (read) record(read.url, [read.content]);
    } else if (tool === "research_sources" || tool === "research_leadership") {
      const prefix = evidenceRefPrefix(childId, event.data.callId);
      for (const item of interviewResearch.safeParse(event.data.output).data
        ?.evidence ?? []) {
        if (
          item.evidenceId.startsWith(prefix) &&
          (requestedIds.has(item.evidenceId) ||
            (opening && item.kind === "earnings" && item.topic !== undefined))
        )
          evidence.set(item.evidenceId, item);
      }
      for (const read of pageResearch.safeParse(event.data.output).data
        ?.pages ?? [])
        record(read.url, [read.content]);
    } else if (tool === "read_filing" || tool === "search_filings") {
      const filing =
        tool === "read_filing"
          ? filingDocumentSchema.safeParse(event.data.output).data
          : filingSearch.safeParse(event.data.output).data?.document;
      if (filing) {
        record(filing.url, filing.passages);
        if (filing.documentUrl !== filing.url)
          record(filing.documentUrl, filing.passages);
      }
    }
  }
  return {
    reads: [...matched].map(([url, passages]) => ({
      url,
      passages: [...passages],
    })),
    evidence: [...evidence.values()],
  };
}
