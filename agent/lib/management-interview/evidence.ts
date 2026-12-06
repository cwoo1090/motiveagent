import { z } from "zod";
import { interviewRelease } from "./releases";

export const interviewRole = z.enum(["CEO", "CFO", "COO", "CTO", "Chair"]);
export const rolePattern = {
  CEO: /\bCEO\b|chief executive officer|대표이사|최고경영자/iu,
  CFO: /\bCFO\b|chief (?:operating (?:and |& ))?financial officer|finance director|director of finance|head of finance|최고재무책임자|재무\s*총괄|재무\s*담당|재무\s*본부장|재경\s*총괄|경영지원\s*(?:부문장|본부장)/iu,
  COO: /\bCOO\b|chief operating officer|최고운영책임자/iu,
  CTO: /\bCTO\b|chief technology officer|최고기술책임자/iu,
  Chair: /\bchair(?:man|woman|person)?\b|이사회 의장/iu,
};

export const interviewEvidence = z.object({
  evidenceId: z.string().min(1).max(48),
  url: z.httpUrl(),
  label: z.string().min(1).max(200),
  excerpt: z.string().min(1).max(1_400),
  kind: z.enum(["leadership", "earnings", "research"]),
  topic: z.enum(["result", "driver", "priority"]).optional(),
  release: interviewRelease.optional(),
});
export const interviewResearch = z.object({
  evidence: z.array(interviewEvidence),
});
export type InterviewEvidence = z.infer<typeof interviewEvidence>;

export function visibleInterviewText(markdown: string) {
  return markdown
    .normalize("NFKC")
    .replace(/\\[nrt]/gu, " ")
    .replace(/!\[[^\]\r\n]*\]\([^\s)]+\)/gu, "")
    .replace(/\[([^\]\r\n]+)\]\([^\s)]+\)/gu, "$1")
    .replace(/^(?:#{1,6}|>)\s+/gmu, "")
    .replace(/\*\*|&amp;/gu, (token) => (token === "&amp;" ? "&" : ""));
}

export function normalizedInterviewText(value: string) {
  return visibleInterviewText(value).replace(/\s+/gu, " ").trim().toLowerCase();
}

const isRoleLine = (value: string) =>
  Object.values(rolePattern).some((pattern) => pattern.test(value));
const heading = /^#{1,6}\s/u;
const linkedName = /^\[[^\]]+\]\([^\s)]+\)$/u;
const tableRow = /^\|.*\|$/u;

export function interviewLeadershipEntries(excerpts: readonly string[]) {
  const entries = new Set<string>();
  for (const excerpt of excerpts) {
    const lines = excerpt
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (const [index, line] of lines.entries()) {
      const roleLine = visibleInterviewText(line);
      if (!isRoleLine(roleLine) || roleLine.length > 420) continue;
      if (tableRow.test(line)) {
        entries.add(roleLine);
        continue;
      }
      const previous = lines[index - 1];
      const next = lines[index + 1];
      if (previous && heading.test(previous) && !isRoleLine(previous)) {
        entries.add(`${visibleInterviewText(previous)}\n${roleLine}`);
      } else if (
        next &&
        linkedName.test(next) &&
        !isRoleLine(visibleInterviewText(next))
      ) {
        entries.add(`${roleLine}\n${visibleInterviewText(next)}`);
      } else {
        entries.add(roleLine);
      }
    }
  }
  let size = 0;
  return [...entries].filter((entry) => {
    size += entry.length;
    return size <= 2_400;
  });
}
