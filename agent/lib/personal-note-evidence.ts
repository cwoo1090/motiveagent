import {
  calls,
  type CallObservation,
  deliveries,
  emptySessionView,
  foldEvents,
  type SessionView,
} from "eve/events";
import { sessions } from "eve/server";
import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { deliveredText } from "@agent/lib/content-text";
import { readEvidenceReferences } from "@agent/lib/evidence-references";
import { evidenceQuestionsSchema } from "@agent/lib/evidence-questions";
import { documentReadByCall } from "@agent/lib/filings/filing-evidence";
import { filingPassageRuns } from "@agent/lib/filings/passage-runs";
import { workerFetchScopeSchema } from "@agent/lib/worker-fetch-scope";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { resolveModeValue } from "@agent/lib/mode";
import {
  credentialText,
  mayRetainWebChatText,
  privateDetails,
  publicPageUrl,
  requestsNoRetention,
} from "@shared/personal-memory/retention";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { webEvidence } from "@agent/lib/web-evidence";
import { isSessionOwned } from "@db/services/sessions";
import type { SessionNoteSource } from "@shared/personal-memory/schema";

export const personalNoteEvidenceSelectionSchema = z.strictObject({
  sourceId: z.string().min(1).max(256),
  quote: z.string().min(1).max(1_600),
});

type Selection = z.infer<typeof personalNoteEvidenceSelectionSchema>;
const fetchInput = z.object({ url: z.url().max(2_048) });
const fetchedPage = z.object({
  content: z.string().min(1).max(256_000),
  contentType: z.string(),
  truncated: z.boolean(),
  url: z.url().max(2_048),
  focus: z.string().optional(),
  questions: evidenceQuestionsSchema.optional(),
});

// Read back to this turn's admission, including an admission queued before its
// turn started. Short turns normally need just the tail of the session.
export async function readPersonalNoteTurnView(
  sessionId: string,
  turnId: string,
  signal: AbortSignal
) {
  const reader = sessions.attach(sessionId);
  let lines = 128;
  let previousStart: number | undefined;
  for (;;) {
    const events = [];
    // oxlint-disable-next-line no-await-in-loop -- The next window depends on the admission found in this one.
    for await (const event of reader.stream({
      startIndex: -lines,
      follow: false,
      signal,
    })) {
      events.push(event);
    }
    const view = foldEvents(emptySessionView(), events);
    const turnDeliveries = deliveries(view, { turnId });
    const hasStart = events.some(
      (event) => event.type === "turn.started" && event.data.turnId === turnId
    );
    const start = events[0]?.meta.position.line ?? 0;
    if (
      start === 0 ||
      start === previousStart ||
      (hasStart &&
        turnDeliveries.length > 0 &&
        turnDeliveries.every((item) => item.source))
    )
      return view;
    previousStart = start;
    lines *= 2;
  }
}

function userDeliveries(
  view: SessionView,
  turnId: string,
  principalId: string
) {
  return deliveries(view, { turnId }).filter(
    ({ source, principal, parts }) =>
      source &&
      "channel" in source &&
      source.channel ===
        (principalId.startsWith("telegram:")
          ? "channel:telegram"
          : "channel:eve") &&
      !source.hook &&
      !source.scheduleId &&
      principal?.type === "user" &&
      principal.id === principalId &&
      parts?.length
  );
}

type PublicSource = Extract<SessionNoteSource, { kind: "tool_result" }>;

function readFilingEvidence(call: CallObservation, sessionId: string) {
  const document = documentReadByCall(call);
  if (!document) return null;
  const sources: PublicSource[] = document.passages
    .flatMap(filingPassageRuns)
    .filter((text) => text.trim() && !credentialText.test(text))
    .map((text) => ({
      kind: "tool_result",
      sessionId,
      sourceId: `call:${call.callId}`,
      observedAt: document.retrievedAt,
      toolName: call.name,
      url: document.url,
      text,
    }));
  return { document, sources };
}

function publicFetchPassages(
  call: CallObservation,
  sessionId: string,
  origin: CallObservation = call,
  page:
    | (z.infer<typeof fetchedPage> & { evidence?: unknown })
    | undefined = fetchedPage.safeParse(call.output).data
): PublicSource[] {
  const observedAt = origin.endedAt;
  if (call.outcome !== "completed" || !observedAt || !page) return [];
  const input = fetchInput.safeParse(call.input);
  const requestedUrl = input.success ? publicPageUrl(input.data.url) : null;
  const url = publicPageUrl(page.url);
  if (
    !requestedUrl ||
    !url ||
    page.content.startsWith("Request failed with status code:")
  )
    return [];
  const excerpts =
    page.evidence === undefined
      ? webEvidence(page, page.focus).excerpts
      : readEvidenceReferences(sessionId, call.callId, url, page.evidence).map(
          (item) => item.passage
        );
  const passages = excerpts.filter((text) => !credentialText.test(text));
  return passages.map((text) => ({
    kind: "tool_result",
    sessionId,
    sourceId: `call:${origin.callId}`,
    observedAt,
    toolName: "web_fetch",
    url,
    requestedUrl: requestedUrl !== url ? requestedUrl : undefined,
    text,
  }));
}

function turnEvidence(
  view: SessionView,
  sessionId: string,
  turnId: string,
  fromUser: ReturnType<typeof userDeliveries>
): SessionNoteSource[] {
  if (!fromUser.length) return [];
  const candidates: SessionNoteSource[] = [];
  for (const delivery of fromUser.slice(-8)) {
    const text = deliveredText(delivery.parts ?? []);
    if (!delivery.startedAt || !text.trim() || credentialText.test(text))
      continue;
    candidates.push({
      kind: "user_message",
      sessionId,
      sourceId: `message:${delivery.deliveryId}`,
      observedAt: delivery.startedAt,
      text,
    });
  }
  const reads: PublicSource[][] = [];
  for (const call of calls(view, { turnId, kind: "tool" }).toReversed()) {
    const sources =
      call.name === "web_fetch"
        ? publicFetchPassages(call, sessionId)
        : readFilingEvidence(call, sessionId)?.sources;
    if (!sources?.length) continue;
    reads.push(sources);
    if (reads.length === 8) break;
  }
  return [...candidates, ...reads.toReversed().flat()];
}

async function currentEvidence(
  context: ToolContext
): Promise<SessionNoteSource[]> {
  const { session } = context;
  const caller = session.auth.current;
  if (
    caller?.principalType !== "user" ||
    !(
      invitedTelegramPrincipal(context) ||
      (context.channel.kind === "channel:eve" &&
        resolveModeValue(context, { interactive: true }))
    ) ||
    !(await isSessionOwned(scopeFromPrincipal(caller), session.id))
  )
    return [];
  const turnId = session.turn.id;
  const view = await readPersonalNoteTurnView(
    session.id,
    turnId,
    context.abortSignal
  );
  return turnEvidence(
    view,
    session.id,
    turnId,
    userDeliveries(view, turnId, caller.principalId)
  );
}

const workerFetchStamp = fetchedPage.extend({
  reusedFetchedPage: z.literal(true).optional(),
  originalFetchCallId: z.string().min(1).optional(),
  fetchScope: workerFetchScopeSchema,
});

// New review reads carry the bounded passages actually displayed by the tool,
// even when the underlying document is too large for a personal note.
const reviewFetchStamp = workerFetchStamp.extend({
  content: z.string().min(1),
  evidence: z.unknown().optional(),
});

const workerFetchRequest = fetchInput.extend({
  format: z.enum(["markdown", "text", "html"]).default("markdown"),
  timeout: z.number().default(30),
  reuseFetchedPage: z.boolean().optional(),
});

// Document identity excludes the browser's text-fragment highlight.
function citedDocuments(answer: string) {
  const cited = new Map<string, string[]>();
  for (const match of answer.matchAll(
    /https:\/\/(?:[^\s<>"`()\]]|\([^\s<>"`()]*\))+/gu
  )) {
    const raw = match[0].replace(/[.,;!?]+$/u, "");
    const url = publicPageUrl(raw);
    if (!url) continue;
    const key = url.replaceAll("(", "%28").replaceAll(")", "%29");
    const highlights = cited.get(key) ?? [];
    const directive = URL.parse(raw)?.hash.split(":~:")[1];
    if (directive)
      highlights.push(...new URLSearchParams(directive).getAll("text"));
    cited.set(key, highlights);
  }
  return cited;
}

// Only successful public reads stamped by the tools for this assignment qualify.
// Chat memory supplies citation filters. Private reviews attach the actual reads.
export function workerPublicDocuments(
  view: SessionView,
  sessionId: string,
  taskId: string,
  revision: number | string,
  cited?: ReadonlyMap<string, string[]>
) {
  if (cited?.size === 0) return [];
  const byDocument = new Map<string, PublicSource[]>();
  const fresh = new Map<
    string,
    { call: CallObservation; request: string; content: string }
  >();
  function keepRead(
    url: string,
    alternative: string,
    readPassages: () => PublicSource[]
  ) {
    const links = [url, alternative]
      .map((key) =>
        cited?.get(key.replaceAll("(", "%28").replaceAll(")", "%29"))
      )
      .filter((items) => items !== undefined);
    if (cited && !links.length) return;
    const highlights = links.flat();
    const passages = readPassages().filter(
      (source) =>
        (cited
          ? !privateDetails.test(source.text)
          : mayRetainWebChatText(source.text) && mayRetainWebChatText(url)) &&
        (!highlights.length ||
          highlights.some((quote) => source.text.includes(quote)))
    );
    const first = passages[0];
    if (!first) return;
    const key = cited ? url : JSON.stringify([url, first.observedAt]);
    // Across focuses, favor the most recent read without duplicating a passage.
    const unique = new Map<string, PublicSource>();
    for (const source of [...passages, ...(byDocument.get(key) ?? [])]) {
      if (!unique.has(source.text)) unique.set(source.text, source);
      if (unique.size === 7) break;
    }
    byDocument.delete(key);
    byDocument.set(key, [...unique.values()]);
  }
  for (const call of calls(view, { kind: "tool" })) {
    if (call.name === "read_filing" || call.name === "search_filings") {
      const filing = readFilingEvidence(call, sessionId);
      const scope = filing?.document.fetchScope;
      if (
        filing &&
        scope?.taskId === taskId &&
        scope.revision === String(revision)
      )
        keepRead(
          filing.document.url,
          filing.document.documentUrl,
          () => filing.sources
        );
      continue;
    }
    if (call.name !== "web_fetch") continue;
    const stamp = (cited ? workerFetchStamp : reviewFetchStamp).safeParse(
      call.output
    );
    const requested = workerFetchRequest.safeParse(call.input);
    if (
      call.outcome !== "completed" ||
      !call.endedAt ||
      !requested.success ||
      !stamp.success ||
      stamp.data.fetchScope.taskId !== taskId ||
      stamp.data.fetchScope.revision !== String(revision)
    )
      continue;
    const page = stamp.data;
    const input = requested.data;
    const url = publicPageUrl(page.url);
    const requestedUrl = publicPageUrl(input.url);
    if (!url || !requestedUrl) continue;
    // Rereading a fetched web page must refer to the original network call.
    const key = JSON.stringify([
      call.turnId,
      input.url,
      input.format,
      input.timeout,
    ]);
    let origin = call;
    if (page.reusedFetchedPage) {
      const original =
        page.originalFetchCallId && fresh.get(page.originalFetchCallId);
      if (
        !input.reuseFetchedPage ||
        !original ||
        original.request !== key ||
        original.content !== page.content ||
        page.url !== input.url ||
        page.truncated
      )
        continue;
      origin = original.call;
    } else if (!page.truncated && page.url === input.url) {
      fresh.set(call.callId, { call, request: key, content: page.content });
    }

    keepRead(url, requestedUrl, () =>
      publicFetchPassages(call, sessionId, origin, cited ? undefined : page)
    );
  }

  return [...byDocument.values()].toReversed();
}

export function captureWorkerPublicSources(
  view: SessionView,
  sessionId: string,
  taskId: string,
  revision: number | string,
  answer: string
): PublicSource[] {
  const documents = workerPublicDocuments(
    view,
    sessionId,
    taskId,
    revision,
    citedDocuments(answer)
  ).slice(0, 7);
  // Cover distinct cited disclosures before including a second passage from one.
  const sources: PublicSource[] = [];
  let chars = 0;
  const count = Math.max(0, ...documents.map((group) => group.length));
  for (let index = 0; index < count; index++) {
    for (const group of documents) {
      const source = group[index];
      if (!source || chars + source.text.length > 4_000) continue;
      sources.push(source);
      chars += source.text.length;
      if (sources.length === 7) return sources;
    }
  }
  return sources;
}

export function capturePersonalNoteTurn(
  view: SessionView,
  sessionId: string,
  turnId: string,
  principalId: string
):
  | { suppress: false; sources: SessionNoteSource[] }
  | { suppress: true; observedAt: string } {
  const fromUser = userDeliveries(view, turnId, principalId);
  const skip = { suppress: false as const, sources: [] };
  if (!fromUser.length) return skip;
  const restriction = fromUser.findLast(({ parts }) =>
    requestsNoRetention(deliveredText(parts ?? []))
  );
  const edits = calls(view, { turnId, kind: "tool" }).filter(
    ({ name }) =>
      name === "notes__forget" ||
      name === "notes__forget_connection" ||
      name === "notes__save"
  );
  const forgotten = edits.findLast(
    ({ name, outcome, output }) =>
      (name === "notes__forget" || name === "notes__forget_connection") &&
      outcome === "completed" &&
      z.object({ status: z.literal("forgotten") }).safeParse(output).success
  );
  const observedAt = forgotten?.endedAt ?? restriction?.startedAt;
  if (observedAt) return { suppress: true, observedAt };
  // An in-turn memory edit already records the user's intent. Reprocessing a
  // forget turn or a correction here could recreate the displaced text.
  if (restriction || edits.length || fromUser.length > 8) return skip;
  let userChars = 0;
  for (const delivery of fromUser) {
    const text = deliveredText(delivery.parts ?? []);
    userChars += text.length;
    if (
      userChars > 4_000 ||
      !delivery.startedAt ||
      !text.trim() ||
      credentialText.test(text) ||
      privateDetails.test(text)
    )
      return skip;
  }

  const sources: SessionNoteSource[] = [];
  let chars = 0;
  for (const source of turnEvidence(view, sessionId, turnId, fromUser)) {
    if (source.kind === "tool_result" && privateDetails.test(source.text))
      continue;
    if (chars + source.text.length > 8_000) continue;
    sources.push(source);
    chars += source.text.length;
    if (sources.length === 8) break;
  }
  return { suppress: false, sources };
}

export async function listPersonalNoteEvidence(context: ToolContext) {
  return (await currentEvidence(context)).map(({ text, ...source }) => ({
    sourceId: source.sourceId,
    kind: source.kind,
    observedAt: source.observedAt,
    url: source.kind === "tool_result" ? source.url : undefined,
    preview: text.slice(0, 320),
  }));
}

export async function resolvePersonalNoteEvidence(
  context: ToolContext,
  selections: readonly Selection[]
): Promise<SessionNoteSource[]> {
  const candidates = await currentEvidence(context);
  return selections.map(({ sourceId, quote }) => {
    const source = candidates.find(
      (candidate) =>
        candidate.sourceId === sourceId && candidate.text.includes(quote)
    );
    if (!source || !quote.trim() || quote.length > 1_600) {
      throw new Error(
        "Select a verbatim passage from available evidence in this conversation turn."
      );
    }
    return { ...source, text: quote };
  });
}
