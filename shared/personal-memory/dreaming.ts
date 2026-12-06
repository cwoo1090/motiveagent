import { z } from "zod";
import {
  firstNoteQuestion,
  personalNoteIdSchema,
  type NoteQuestionOrigin,
  type PersonalNoteContent,
} from "./schema";

export type DreamNote = Pick<
  PersonalNoteContent,
  "kind" | "title" | "body" | "sources"
> & {
  id: string;
  revision: number;
  questionOrigin?: NoteQuestionOrigin | null;
};

export function researchCaseOrigin(note: DreamNote) {
  return note.kind === "profile"
    ? null
    : (note.questionOrigin ?? firstNoteQuestion(note.sources));
}

export interface DreamUserEvidence {
  note: DreamNote;
  source: Extract<DreamNote["sources"][number], { kind: "user_message" }>;
}

export function hasIndependentDreamEvidence(
  userId: string,
  evidence: readonly DreamUserEvidence[]
) {
  return evidence.some((a) =>
    evidence.some((b) => {
      if (a.note.id === b.note.id) return false;
      if (a.source.sessionId !== b.source.sessionId) return true;
      if (
        !userId.startsWith("telegram:") ||
        a.source.sourceId === b.source.sourceId
      )
        return false;
      const left = researchCaseOrigin(a.note);
      const right = researchCaseOrigin(b.note);
      return (
        left !== null &&
        right !== null &&
        (left.sessionId !== right.sessionId || left.sourceId !== right.sourceId)
      );
    })
  );
}

const versionedId = z.strictObject({
  id: personalNoteIdSchema,
  revision: z.number().int().positive(),
});

export const dreamCitationSchema = z.strictObject({
  noteId: personalNoteIdSchema,
  noteRevision: z.number().int().positive(),
  sourceIndex: z.number().int().min(0).max(7),
  excerpt: z.string().trim().min(1).max(800),
  role: z.enum(["support", "limit"]),
});
export type DreamCitation = z.infer<typeof dreamCitationSchema>;

const content = z.strictObject({
  title: z.string().trim().min(1).max(160),
  interpretation: z.string().trim().min(1).max(800),
  applicationScope: z.string().trim().min(1).max(400),
  openQuestion: z.string().trim().min(1).max(400).nullable(),
  citations: z.array(dreamCitationSchema).min(2).max(8),
});

export const dreamConnectionSchema = versionedId.extend(content.shape);
export type DreamConnection = z.infer<typeof dreamConnectionSchema>;

export const dreamChangeSchema = z.union([
  z.null(),
  content.extend({
    action: z.literal("write"),
    target: versionedId.nullable(),
  }),
  z.strictObject({
    action: z.literal("retire"),
    target: versionedId,
    citations: z.array(dreamCitationSchema).min(1).max(8),
  }),
]);
export type DreamChange = z.infer<typeof dreamChangeSchema>;

const koreanOccasion =
  /이번\s*(?:에만|만큼은|만(?=\s|$))|(?:이번|이)\s*(?:회사|종목|건|경우|분기|조사|비교|실적)(?:\s*발표)?\s*(?:에서만|에만|에\s*한(?:해|정)|만큼은)/u;
const koreanLimitedRequest =
  /(?:이번에는|이번엔|이번\s*(?:건|조사|경우|분기)(?:에는|엔|에|은|는)?)\s*[^.!?。！？\n]{0,100}?(?:[\p{L}\p{N}]만(?:\s|$|을|봐|보|확인|살펴|검토|비교)|한정)/u;
const englishOccasion =
  /\bone[- ]off\b|\b(?:just|only)\s+(?:for\s+)?(?:this|that)\s+(?:one |particular )?(?:time|case|instance|occasion|quarter|company|analysis|comparison|report|review)\b|\b(?:this|that)\s+(?:particular |one )?(?:time|case|instance|occasion|quarter|company|analysis|comparison|report|review)\s+(?:only|alone)\b/iu;
const englishLimitedRequest = /\bthis time\b[^.!?\n]{0,100}\b(?:only|just)\b/iu;
const oneOffSignals = [
  koreanOccasion,
  koreanLimitedRequest,
  englishOccasion,
  englishLimitedRequest,
];
const standingScope =
  /평소|항상|매번|앞으로(?:는|도)?|언제나|공통적으로|일반적으로|\b(?:always|usually|normally|as a rule|in general|from now on|every time|across (?:all )?(?:companies|issuers|sectors))\b/iu;

// A later sentence in the same original message can limit an earlier clause.
// An independently quoted standing instruction can coexist with that exception.
export function isOneOffDreamStatement(source: string, excerpt = source) {
  return (
    oneOffSignals.some((signal) => signal.test(excerpt)) ||
    (!standingScope.test(excerpt) &&
      oneOffSignals.some((signal) => signal.test(source)))
  );
}
