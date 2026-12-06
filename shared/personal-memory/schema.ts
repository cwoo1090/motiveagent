import { z } from "zod";

export const personalNoteIdSchema = z.uuid();

// Attached by the WebChat channel after it resolves a published finding in
// this caller's own conversation. A later edit must match this note version.
export const findingReplyBasisSchema = z.strictObject({
  findingId: z.uuid(),
  noteId: personalNoteIdSchema,
  noteRevision: z.number().int().positive(),
});

const sourceFields = {
  sessionId: z.string().min(1).max(256),
  sourceId: z.string().min(1).max(256),
  observedAt: z.iso.datetime({ offset: true }),
  text: z.string().min(1).max(8_000),
};

const sessionNoteSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...sourceFields,
    kind: z.literal("user_message"),
    findingReply: findingReplyBasisSchema.optional(),
  }),
  z.strictObject({
    ...sourceFields,
    kind: z.literal("tool_result"),
    toolName: z.string().min(1).max(100),
    url: z.httpUrl().max(4_096),
    requestedUrl: z.httpUrl().max(4_096).optional(),
  }),
]);

export type SessionNoteSource = z.infer<typeof sessionNoteSourceSchema>;

const publicFilingSourceSchema = z
  .strictObject({
    kind: z.literal("public_filing"),
    provider: z.literal("dart"),
    receiptId: z.string().regex(/^\d{14}$/u),
    issuer: z.string().trim().min(1).max(200),
    publishedAt: z.iso.datetime({ offset: true }),
    documentUrl: z.httpUrl().max(4_096),
    url: z.httpUrl().max(4_096),
    section: z.string().min(1).max(160),
    observedAt: sourceFields.observedAt,
    text: z.string().trim().min(1).max(1_600),
  })
  .refine((source) => {
    const document = URL.parse(source.documentUrl);
    return (
      source.url ===
        `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${source.receiptId}` &&
      document?.origin === "https://dart.fss.or.kr" &&
      document.pathname === "/report/viewer.do" &&
      document.searchParams.get("rcpNo") === source.receiptId &&
      /^\d+$/u.test(document.searchParams.get("dcmNo") ?? "") &&
      !document.username &&
      !document.password
    );
  }, "Filing source URL must identify the original DART receipt.");
export type PublicFilingSource = z.infer<typeof publicFilingSourceSchema>;
const personalNoteSourceSchema = z.union([
  sessionNoteSourceSchema,
  publicFilingSourceSchema,
]);
export type PersonalNoteSource = z.infer<typeof personalNoteSourceSchema>;

export function firstNoteQuestion(sources: readonly PersonalNoteSource[]) {
  const first = sources
    .filter(
      (
        source
      ): source is Extract<PersonalNoteSource, { kind: "user_message" }> =>
        source.kind === "user_message" &&
        source.sourceId.startsWith("message:") &&
        source.sourceId.length > 8
    )
    .toSorted((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))[0];
  return first
    ? { sessionId: first.sessionId, sourceId: first.sourceId }
    : null;
}

export type NoteQuestionOrigin = NonNullable<
  ReturnType<typeof firstNoteQuestion>
>;

export interface ChatTaskMemoryHandoff {
  query: string;
  completedSources?: Extract<PersonalNoteSource, { kind: "tool_result" }>[];
  userSource: Extract<PersonalNoteSource, { kind: "user_message" }>;
  selection?: {
    scopeKey: string;
    notes: { id: string; revision: number }[];
  };
}

const noteContentSchema = z.strictObject({
  kind: z.enum(["research", "profile"]).optional(),
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(12_000),
  sources: z.array(personalNoteSourceSchema).min(1).max(8),
});

export type PersonalNoteContent = z.infer<typeof noteContentSchema>;
export const savePersonalNoteSchema = noteContentSchema.extend({
  id: personalNoteIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  sources: z.array(sessionNoteSourceSchema).max(8),
  retainedSourceIndexes: z
    .array(z.number().int().min(0).max(7))
    .max(8)
    .optional(),
});
export const saveFilingUpdateSchema = savePersonalNoteSchema.extend({
  kind: z.literal("research"),
  expectedRevision: z.number().int().positive(),
  sources: z.array(publicFilingSourceSchema).min(1).max(7),
});
export const forgetPersonalNoteSchema = savePersonalNoteSchema.pick({
  id: true,
  expectedRevision: true,
});
export const findPersonalNotesSchema = z.strictObject({
  query: z.string().trim().max(200).default(""),
  offset: z.number().int().nonnegative().default(0),
});
