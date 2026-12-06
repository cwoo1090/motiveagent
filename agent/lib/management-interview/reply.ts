import { calls, type SessionView } from "eve/events";
import { z } from "zod";
import { supportsBriefingContext } from "./briefing";
import {
  interviewEvidence,
  interviewRole,
  normalizedInterviewText as normalize,
  rolePattern,
  visibleInterviewText,
  type InterviewEvidence,
} from "./evidence";

export const interviewToolName = "run_management_interview";
export const interviewGreetingId = "interview-greeting";
export const defaultInterviewQuestion = "어떤 부분이 궁금하십니까?";

const source = z.object({
  url: z.httpUrl().refine((url) => new URL(url).protocol === "https:"),
  label: z.string().trim().min(1).max(90),
  excerpt: z.string().trim().min(12).max(500),
});
const evidencePointer = z.object({ evidenceId: z.string().min(1).max(48) });
const citationSchema = z.union([evidencePointer, source]);
export type InterviewCitation = z.infer<typeof citationSchema>;
const participant = z.object({
  role: interviewRole,
  name: z.string().trim().min(2).max(100),
  title: z.string().trim().min(2).max(100).optional(),
  remit: z.string().trim().min(2).max(120).optional(),
  source: citationSchema,
});
const factSchema = z.object({
  text: z.string().trim().min(1).max(350),
  source: citationSchema,
  purpose: interviewEvidence.shape.topic,
});

export const interviewDraft = z.object({
  participants: z.array(participant),
  speakerId: z.string().min(1).max(140).nullable(),
  facts: z.array(factSchema).max(4),
  gap: z.string().trim().max(350),
  clarification: z.string().trim().max(260),
});

export const interviewBriefingDraft = z.object({
  facts: z
    .array(
      factSchema.extend({
        source: evidencePointer,
        purpose: interviewEvidence.shape.topic.unwrap(),
      })
    )
    .max(4),
});

export const interviewOpeningDraft = interviewDraft
  .pick({ participants: true, speakerId: true })
  .extend({
    participants: z.array(participant.extend({ source: evidencePointer })),
    facts: interviewBriefingDraft.shape.facts,
  });

const roleLabel = {
  CEO: "CEO",
  CFO: "CFO",
  COO: "COO",
  CTO: "CTO",
  Chair: "이사회 의장",
};
type Draft = z.infer<typeof interviewDraft>;
export type InterviewParticipant = Omit<
  Draft["participants"][number],
  "source"
> & {
  id: string;
  source: z.infer<typeof source>;
};

const missingEvidence =
  "질문하신 내용은 공개 자료에서 확인되는 범위가 제한적입니다.";

const scales = new Map([
  ["십", 10],
  ["백", 100],
  ["천", 1_000],
  ["만", 10_000],
  ["억", 100_000_000],
  ["조", 1_000_000_000_000],
  ["million", 1_000_000],
  ["billion", 1_000_000_000],
  ["trillion", 1_000_000_000_000],
]);
const abbreviatedScales = new Map([
  ["m", 1_000_000],
  ["b", 1_000_000_000],
  ["t", 1_000_000_000_000],
]);
function figures(value: string) {
  const text = visibleInterviewText(value)
    .toLowerCase()
    .replace(/\bfy[ \t]*(\d{2})(?!\d)/gu, "fy20$1");
  const amounts: {
    value: number;
    scale: number;
    end: number;
    korean: boolean;
    percent: boolean;
  }[] = [];
  for (const match of text.matchAll(
    /([$€£₩])?[ \t]*(\d+(?:[.,]\d+)*)(?:[ \t]*([십백천]?[만억조]|[십백천]|million\b|billion\b|trillion\b|[mbt]\b|%|percent\b|퍼센트))?/gu
  )) {
    const [token, currency, number, rawUnit] = match;
    const unit = rawUnit ?? "";
    const korean = /^(?:[십백천]?[만억조]|[십백천])$/u.test(unit);
    const scale =
      scales.get(unit) ??
      (korean && unit.length === 2
        ? (scales.get(unit.charAt(0)) ?? 1) * (scales.get(unit.charAt(1)) ?? 1)
        : undefined) ??
      (currency ? abbreviatedScales.get(unit) : undefined) ??
      1;
    const amount = Number(number?.replaceAll(",", "")) * scale;
    const end = match.index + token.length;
    const previous = amounts.at(-1);
    // Korean monetary amounts can contain descending units on one line.
    if (
      korean &&
      previous?.korean &&
      previous.scale > scale &&
      /^[ \t]*$/u.test(text.slice(previous.end, match.index))
    ) {
      previous.value += amount;
      previous.scale = scale;
      previous.end = end;
    } else {
      amounts.push({
        value: amount,
        scale,
        korean,
        end,
        percent: ["%", "percent", "퍼센트"].includes(unit),
      });
    }
  }
  return amounts.map(
    (amount) => String(amount.value) + (amount.percent ? "%" : "")
  );
}
const optionalText = (text: string) =>
  /^(?:없음|none|n\/a|해당 없음)[.!]?$/iu.test(text) ? "" : text;
const plainLabel = (value: string) =>
  value.replace(/[[\]()\n\r]/gu, " ").trim();
const formerRole =
  /\b(?:former|ex[- ])\s*(?:CEO|CFO|COO|CTO|chair|chief\b)|(?:^|\s)전\s+(?:CEO|CFO|COO|CTO|대표이사|최고경영자|재무총괄)/iu;
const roleUncertainty =
  /(?:\b(?:CEO|CFO|COO|CTO)\b|대표이사|경영진|재무\s*(?:담당|책임자)|임원).{0,35}(?:없|미확인|확인(?:되지|하지|하기 어렵|할 수 없)|찾지 못|공개되지|unavailable|not (?:found|confirmed))/iu;
const provisionalLabel = /잠정|\bpreliminary\b/iu;

function isSpokenBriefing(text: string, excerpt: string) {
  return (
    /[가-힣]{2}/u.test(text) &&
    !/(?:^|\n)\s*>|공식 발표 원문|[“"]\s*[^”"\n]{20,}[”"]/u.test(text) &&
    normalize(text) !== normalize(excerpt)
  );
}

function factWithVerifiedPeriod(
  text: string,
  release: InterviewEvidence["release"]
) {
  if (!release) return text;
  const verified = (match: string, year: string, quarter: string) =>
    (year.length === 2 ? 2_000 + Number(year) : Number(year)) ===
      release.fiscalYear && Number(quarter) === release.quarter
      ? ""
      : match;
  return text
    .replace(
      /(?:(?:회계연도|FY)\s*)?(\d{4})\s*(?:년|회계연도)?\s*([1-4])\s*분기/giu,
      verified
    )
    .replace(/\bFY\s*(20\d{2}|\d{2})\s*Q([1-4])\b/giu, verified)
    .replace(
      /(?<!\d)([1-4])\s*분기/gu,
      (match, quarter: string, offset: number, input: string) =>
        Number(quarter) === release.quarter &&
        !/\d{4}\s*(?:년|회계연도)?\s*$/u.test(input.slice(0, offset))
          ? ""
          : match
    );
}

function executiveTitle(executive: InterviewParticipant) {
  return executive.title &&
    containsInterviewExcerpt(executive.source.excerpt, executive.title)
    ? plainLabel(executive.title)
    : roleLabel[executive.role];
}

export function interviewGreeting(
  company: string,
  executive?: InterviewParticipant
) {
  const label = plainLabel(company);
  const officialTitle = executive ? executiveTitle(executive) : "";
  const greetingTitle = /[가-힣]/u.test(officialTitle) ? officialTitle : "CEO";
  return executive
    ? `안녕하십니까. ${label} ${greetingTitle} ${plainLabel(executive.name)}입니다. 최근 실적 발표를 바탕으로 주주 질의응답을 시작하겠습니다.`
    : `안녕하십니까. ${label}의 최근 실적 발표를 바탕으로 주주 질의응답을 시작하겠습니다.`;
}

function optionalRemark(text: string) {
  return roleUncertainty.test(text) || /모의|\bsimulat(?:ed|ion)\b/iu.test(text)
    ? ""
    : optionalText(text);
}

export function containsInterviewExcerpt(passage: string, excerpt: string) {
  return normalize(passage).includes(normalize(excerpt));
}

export function matchesInterviewSource(left: string, right: string) {
  if (left === right) return true;
  const a = URL.parse(left);
  const b = URL.parse(right);
  return Boolean(
    a &&
    b &&
    a.origin === b.origin &&
    a.search === b.search &&
    a.pathname.toLowerCase().replace(/\/$/u, "") ===
      b.pathname.toLowerCase().replace(/\/$/u, "")
  );
}

export function renderInterview(
  draft: Draft,
  sourcesRead: {
    evidence: readonly InterviewEvidence[];
    reads: readonly { url: string; passages: readonly string[] }[];
  },
  roster: readonly InterviewParticipant[],
  previousSpeaker: string | null,
  briefing = false
) {
  const evidence = new Map(
    sourcesRead.evidence.map((item) => [item.evidenceId, item])
  );
  const readUrl = (reference: z.infer<typeof source>) =>
    sourcesRead.reads.find(
      (read) =>
        matchesInterviewSource(read.url, reference.url) &&
        read.passages.some((passage) =>
          containsInterviewExcerpt(passage, reference.excerpt)
        )
    )?.url;
  function verifiedLegacy(citation: InterviewCitation) {
    if (briefing || !("url" in citation)) return undefined;
    const url = readUrl(citation);
    return url ? { ...citation, url } : undefined;
  }
  const participants = new Map(
    roster.map((person) => [normalize(person.name), person])
  );
  const aliases = new Map<string, string | null>();
  for (const person of draft.participants) {
    const proof =
      "evidenceId" in person.source
        ? evidence.get(person.source.evidenceId)
        : undefined;
    const verified =
      proof?.kind === "leadership"
        ? { url: proof.url, label: proof.label, excerpt: proof.excerpt }
        : verifiedLegacy(person.source);
    const key = normalize(person.name);
    if (
      !verified ||
      !containsInterviewExcerpt(verified.excerpt, person.name) ||
      !rolePattern[person.role].test(verified.excerpt) ||
      formerRole.test(verified.excerpt)
    )
      continue;
    const existing = participants.get(key);
    const id = existing?.id ?? key;
    if (proof) {
      const prior = aliases.get(proof.evidenceId);
      aliases.set(
        proof.evidenceId,
        prior === undefined || prior === id ? id : null
      );
    }
    participants.set(key, {
      id,
      name: person.name,
      role: person.role,
      source: verified,
      title:
        person.title && containsInterviewExcerpt(verified.excerpt, person.title)
          ? person.title
          : existing?.title,
      remit:
        person.remit && containsInterviewExcerpt(verified.excerpt, person.remit)
          ? person.remit
          : existing?.remit,
    });
  }
  const selectedId =
    draft.speakerId &&
    (aliases.get(draft.speakerId) ?? normalize(draft.speakerId));
  const selected = Array.from(participants.values()).find(
    (person) => person.id === selectedId
  );
  const executive =
    briefing && selected?.role !== "CEO"
      ? Array.from(participants.values()).find(
          (person) => person.role === "CEO"
        )
      : selected;
  const title = executive ? executiveTitle(executive) : "";
  const usedTopics = new Set<InterviewEvidence["topic"]>();
  const resultExcerpts = new Set<string>();
  const facts = draft.facts
    .flatMap((fact) => {
      const proof =
        "evidenceId" in fact.source
          ? evidence.get(fact.source.evidenceId)
          : undefined;
      const verified =
        proof && (!briefing || proof.kind === "earnings")
          ? { url: proof.url, label: proof.label, excerpt: proof.excerpt }
          : verifiedLegacy(fact.source);
      if (!verified || roleUncertainty.test(fact.text)) return [];
      if (
        briefing &&
        (!isSpokenBriefing(fact.text, verified.excerpt) ||
          !supportsBriefingContext(fact.text, verified.excerpt, fact.purpose))
      )
        return [];
      const release = proof?.release;
      const preliminary = release?.status === "preliminary";
      const prefix =
        !briefing && preliminary && !provisionalLabel.test(fact.text)
          ? "잠정실적 · "
          : "";
      const checked = {
        ...fact,
        text: prefix + fact.text,
        source: verified,
        preliminary,
        topic: fact.purpose ?? proof?.topic,
        figuresInSpeech: briefing
          ? figures(
              factWithVerifiedPeriod(fact.text, release).replace(
                /\b[A-Z]+[0-9]+[A-Z0-9]*\b/giu,
                ""
              )
            ).length
          : 0,
      };
      const reportsWrongStatus =
        release &&
        (release.status === "preliminary"
          ? /확정|\bfinalized\b/iu.test(fact.text)
          : provisionalLabel.test(fact.text));
      if (
        !reportsWrongStatus &&
        figures(factWithVerifiedPeriod(fact.text, release)).every((value) =>
          figures(verified.excerpt).includes(value)
        )
      )
        return [checked];
      return [];
    })
    .filter(({ topic, source: proof }) => {
      if (!briefing || !topic) return true;
      if (topic === "result") {
        if (resultExcerpts.has(proof.excerpt) || resultExcerpts.size >= 2)
          return false;
        resultExcerpts.add(proof.excerpt);
        return true;
      }
      if (usedTopics.has(topic)) return false;
      usedTopics.add(topic);
      return true;
    })
    .slice(0, 4);
  const sources = [
    ...new Map(
      [
        ...(!briefing && executive && executive.id !== previousSpeaker
          ? [executive.source]
          : []),
        ...facts.map((fact) => fact.source),
      ].map((item) => [item.url, item])
    ).values(),
  ];
  const introduction =
    executive && executive.id !== previousSpeaker
      ? `이 질문은 제가 답변드리겠습니다. ${title} ${plainLabel(executive.name)}입니다.`
      : "";
  const clarification = !facts.length
    ? optionalRemark(draft.clarification)
    : "";
  const gap = !figures(draft.gap).length ? optionalRemark(draft.gap) : "";
  const links = sources
    .map(
      ({ label, url }) =>
        `[${plainLabel(label)}](${new URL(url).href.replace(/[()]/gu, encodeURIComponent)})`
    )
    .join(" · ");
  const statements = facts.map(({ text }) => text);
  const splitAt = Math.ceil(statements.length / 2);
  const briefingText = [
    statements.slice(0, splitAt).join(" "),
    statements.slice(splitAt).join(" "),
  ]
    .filter(Boolean)
    .join("\n\n");
  const briefingPrefix =
    facts.some(({ preliminary }) => preliminary) &&
    !provisionalLabel.test(briefingText)
      ? "잠정 집계 기준으로 "
      : "";
  const lines = clarification
    ? [clarification]
    : briefing
      ? [
          facts.length
            ? briefingPrefix + briefingText
            : "지금 확인된 자료만으로는 최근 실적을 정확히 말씀드리기 어렵습니다.",
          links,
        ]
      : [
          executive ? `**${title} · ${plainLabel(executive.name)}**` : "",
          introduction,
          ...facts.map(({ text }) => text),
          gap || (!facts.length ? missingEvidence : ""),
          links,
        ];

  return {
    participants: [...participants.values()],
    speaker: executive?.id ?? null,
    references: facts.map(({ source: proof, topic }) => ({
      url: proof.url,
      excerpt: proof.excerpt,
      ...(topic && { topic }),
    })),
    briefingSentences: briefing
      ? [
          ...new Intl.Segmenter("ko", { granularity: "sentence" }).segment(
            briefingText
          ),
        ].filter(({ segment }) => segment.trim().length > 0).length
      : 0,
    factCount: facts.length,
    tooManyFigures:
      facts.reduce((sum, fact) => sum + fact.figuresInSpeech, 0) > 1,
    contextCount: facts.filter(
      ({ topic }) => topic === "driver" || topic === "priority"
    ).length,
    text: lines.filter(Boolean).join("\n\n"),
  };
}

export const interviewReceipt = z.object({
  kind: z.literal("management-interview"),
  phase: z.enum(["introduction", "evidence", "closed"]).optional(),
  references: z
    .array(interviewEvidence.pick({ url: true, excerpt: true, topic: true }))
    .optional(),
  text: z.string().min(1),
  greeting: z.string().min(1).optional(),
  followUp: z.string().trim().min(1).optional(),
});

export function completedInterviewReply(view: SessionView, turnId: string) {
  if (calls(view, { kind: "tool", name: "run_backtest", turnId }).length)
    return undefined;
  const result = calls(view, { kind: "tool", name: interviewToolName, turnId })
    .filter(({ outcome }) => outcome === "completed")
    .findLast((call) => interviewReceipt.safeParse(call.output).success);
  return interviewReceipt.safeParse(result?.output).data;
}

// The final wording belongs to the root agent. Check newly worded figures and
// links against this turn's accepted research before the shared sender delivers it.
export function checkInterviewMessage(
  receipt: z.infer<typeof interviewReceipt>,
  parts: string[],
  links: string[]
) {
  const references = receipt.references ?? [];
  const cited = [...receipt.text.matchAll(/\]\((https?:\/\/[^\s)]+)\)/gu)].map(
    (match) => match[1]
  );
  const urls = new Set([...cited, ...references.map(({ url }) => url)]);
  const text = parts.join("\n");
  const inline = [...text.matchAll(/https?:\/\/[^\s)\]]+/gu)].map(
    ([url]) => url
  );
  if ([...links, ...inline].some((url) => !urls.has(url)))
    throw new Error(
      "Use only source URLs from this turn's verified interview evidence."
    );
  const accepted = new Set(figures(receipt.text));
  const prose = text
    .replace(/^\s*\d+[.)]\s+/gmu, "")
    .replace(/https?:\/\/[^\s)\]]+/gu, "");
  const unverified = [
    ...new Set(figures(prose).filter((value) => !accepted.has(value))),
  ];
  if (unverified.length)
    throw new Error(
      `Unverified figures in the answer or question: ${unverified.join(", ")}. Remove them or use the exact figures and units in the checked notes below. Explain any remaining context in words.\n${receipt.text}`
    );
}
