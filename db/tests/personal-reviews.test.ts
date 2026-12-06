import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  claimPersonalReview,
  preparePersonalReview,
  finishPersonalReview as finishReviewBatch,
  failPersonalReview,
  registerPersonalReviewScope,
  erasePersonalReviewHistory,
} from "@db/services/personal-reviews";
import { claimSession } from "@db/services/sessions";
import { ensureScope } from "@db/services/scope";
import { recordWebChatDeliveredTurns } from "@db/services/webchat-delivered";
import type { PersonalReviewDecision } from "@shared/personal-memory/review";
import type { ReviewResearchResult } from "@shared/personal-memory/review-research";
import {
  claimPersonalReviewResearch,
  failPersonalReviewResearch,
  finishPersonalReviewResearch,
} from "@db/services/personal-review-research";

import {
  claimPersonalReviewContact,
  failPersonalReviewContact,
  finishPersonalReviewContact,
} from "@db/services/personal-review-contact";
import type { ReviewContactDecision } from "@shared/personal-memory/review-contact";
import { canEnrollForReview } from "@db/services/webchat-pilot";

vi.mock(import("@db/services/webchat-pilot"), async (original) => ({
  ...(await original()),
  canEnrollForReview: vi.fn<typeof canEnrollForReview>(() => false),
}));

const client = new PGlite();
const database = drizzle(client, { schema });
const scope = { workspaceId: "w", userId: "alice" };
const namespace = "deployment";
const key = "memory-a";
const session = "webchat-alice";
const base = Date.now();
const minute = (n: number) => new Date(base + 60_000 * n);
const decision: PersonalReviewDecision = {
  action: "investigate",
  origin: { sessionId: session, turnId: "earnings" },
  reason: "The earlier answer considered company earnings only.",
  question: "Did the industry behave similarly?",
  method: "Compare same-session peer returns.",
  stopCondition: "A matched comparison or documented coverage gap.",
};

const staged = {
  ...decision,
  checkPlan: {
    kind: "cash_conversion",
    cashMeasure: "growth_direction",
    issuer: null,
    period: null,
    firstComparison: "Compare reported profit and operating cash flow.",
    stopWhen: "The same-period change is sufficiently explained.",
    followUp: null,
    unavailableWhen: "The cash-flow measure has no comparable period.",
    userExcerpt: "price drop",
    answerExcerpt: "Revenue was higher",
  },
} satisfies PersonalReviewDecision;

const held: ReviewResearchResult = {
  status: "held",
  baseline: {
    sessionId: session,
    turnId: "earnings",
    answerExcerpt: "Revenue was higher",
  },
  summary: "A comparable cash flow statement could not be identified.",
  limitation: "Issuer and quarter are ambiguous.",
  steps: [],
};

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only replace the PostgreSQL transport; the isolated driver supports the same Drizzle calls.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite provides the DB operations used here.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  vi.mocked(canEnrollForReview).mockReturnValue(false);
  await database.delete(schema.workspaces);
  await ensureScope(scope);
  await claimSession(scope, session);
  await database.insert(schema.chats).values({
    workspaceId: "w",
    sessionId: session,
    channel: "channel:eve",
    title: "Market reaction",
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

async function addReceipt(turnId: string, at: number) {
  await recordWebChatDeliveredTurns(namespace, scope, key, session, [
    {
      turnId,
      originMessageIds: [`message:${turnId}`],
      relatedNoteIds: [],
      question: "Why did the price drop after earnings?",
      answers: ["Revenue was higher but the stock fell."],
      deliveredAt: minute(at),
    },
  ]);
}
async function enroll() {
  await registerPersonalReviewScope(namespace, scope, key, session, minute(0));
  await addReceipt("earnings", 1);
}
async function claim(at: number) {
  const job = await claimPersonalReview(namespace, minute(at));
  if (!job) throw new Error("Expected a due review.");
  return job;
}

function finishPersonalReview(
  job: Parameters<typeof finishReviewBatch>[0],
  prepared: Parameters<typeof finishReviewBatch>[1],
  selected: PersonalReviewDecision | null,
  now: Date
) {
  return finishReviewBatch(job, prepared, selected && [selected], now);
}

async function decideAt(at: number, value: PersonalReviewDecision) {
  const job = await claim(at);
  const prepared = await preparePersonalReview(job, minute(at));
  expect(await finishPersonalReview(job, prepared, value, minute(at))).toBe(
    true
  );
}

const source = {
  issuer: "Test company",
  corpCode: "01234567",
  fiscalYear: 2024,
  period: "annual" as const,
  periodLabel: "FY2024",
  previousPeriodLabel: "FY2023",
  receiptId: "20250201000001",
  url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250201000001",
  filingDate: "2025-02-01",
  retrievedAt: minute(32).toISOString(),
};
const observed = {
  ...held,
  status: "completed",
  summary: "Cash rose.",
  steps: [
    {
      tool: "filing_comparison",
      input: {
        company: "Test company",
        fiscalYear: 2024,
        period: "annual",
        kind: "cash_conversion",
        cashMeasure: "growth_direction",
        pricingScope: null,
        asOf: minute(31).toISOString(),
      },
      source,
      excerpts: ["Cash = 125."],
      values: [
        {
          label: "Operating cash",
          unit: "KRW",
          current: "125",
          previous: "101",
        },
        {
          label: "Operating profit",
          unit: "KRW",
          current: "100",
          previous: "100",
        },
      ],
      calculation: "125 > 101",
      observation: "Cash rose from 101 to 125.",
    },
  ],
} satisfies ReviewResearchResult;
const preview = {
  action: "send_now",
  reason: "The investor is considering earnings.",
  draft: {
    sessionId: session,
    turnId: "earnings",
    text: "The reported operating cash flow rose.",
    sourceUrls: [source.url],
  },
  timing: {
    sessionId: session,
    turnId: "earnings",
    userQuote: "after earnings",
  },
  evidence: { stepIndex: 0, quote: "Cash rose from 101 to 125." },
} satisfies ReviewContactDecision;

async function finishResearchForContact(
  result: ReviewResearchResult = observed
) {
  await enroll();
  await decideAt(31, staged);
  const research = await claimPersonalReviewResearch(namespace, minute(31));
  if (!research) throw new Error("Missing private research.");
  expect(await finishPersonalReviewResearch(research, result, minute(32))).toBe(
    true
  );
  return research;
}

it("keeps a completed private report with no eligible source out of the contact queue", async () => {
  const report = {
    ...held,
    method: "public_research",
    status: "completed",
    summary: "No additional disclosure was identified.",
    limitation: "The search index is incomplete.",
    steps: [],
  } satisfies ReviewResearchResult;
  await finishResearchForContact(report);
  expect(await claimPersonalReviewContact(namespace, minute(33))).toBeNull();
  expect(await database.select().from(schema.personalReviewRuns)).toMatchObject(
    [{ researchState: "completed", researchResult: report, contactState: null }]
  );
  expect(
    await database.select().from(schema.webChatReviewPublications)
  ).toHaveLength(0);
});

it.each(["send_now", "use_on_return"] as const)(
  "keeps worker findings private until the contact decision is %s",
  async (action) => {
    vi.mocked(canEnrollForReview).mockReturnValue(true);
    await database.insert(schema.webChatPilotEnrollments).values({
      ...scope,
      namespace,
      enrolledAt: minute(0),
    });
    const url = "https://www.sec.gov/Archives/example.htm";
    const quote = "The quarterly report was filed on February 1.";
    const observation = "The worker says the filing was late.";
    const research = await finishResearchForContact({
      ...observed,
      method: "public_research",
      summary: "Private interpretation.",
      steps: [
        {
          tool: "public_source_read",
          source: { url, retrievedAt: minute(32).toISOString() },
          excerpts: ["Company heading.", quote],
          values: [],
          calculation: null,
        },
      ],
    });
    expect(
      await database.select().from(schema.webChatReviewPublications)
    ).toHaveLength(0);
    const job = await claimPersonalReviewContact(namespace, minute(33));
    if (!job)
      throw new Error("Missing contact assessment for worker evidence.");
    const draft = {
      ...preview,
      draft: { ...preview.draft, text: quote, sourceUrls: [url] },
    };
    await expect(
      finishPersonalReviewContact(
        job,
        { ...draft, evidence: { stepIndex: 0, quote: observation } },
        minute(33)
      )
    ).rejects.toThrow("verified source");
    expect(
      await finishPersonalReviewContact(
        job,
        action === "send_now"
          ? { ...draft, evidence: { stepIndex: 0, quote } }
          : {
              action,
              reason: "Keep for a later conversation.",
              draft: null,
              evidence: null,
              timing: null,
            },
        minute(33)
      )
    ).toBe(true);
    const publications = await database
      .select({
        id: schema.webChatReviewPublications.id,
        sourceUrl: schema.webChatReviewPublications.sourceUrl,
        sourceLabel: schema.webChatReviewPublications.sourceLabel,
        text: schema.webChatReviewPublications.text,
        evidence: schema.webChatReviewPublications.evidence,
      })
      .from(schema.webChatReviewPublications);
    expect(publications).toMatchObject(
      action === "send_now"
        ? [
            {
              id: research.runId,
              sourceUrl: url,
              sourceLabel: "www.sec.gov",
              text: quote,
              evidence: { summary: quote, steps: [{ observation: quote }] },
            },
          ]
        : []
    );
  }
);

it.each(["completed", "held"] as const)(
  "admits a verified %s result once, grounds its private draft, and keeps visible history intact",
  async (status) => {
    const research = await finishResearchForContact({ ...observed, status });
    expect(
      await finishPersonalReviewResearch(research, observed, minute(32))
    ).toBe(false);
    expect(
      await claimPersonalReviewContact("foreign-deployment", minute(32))
    ).toBeNull();
    const [a, b] = await Promise.all([
      claimPersonalReviewContact(namespace, minute(32)),
      claimPersonalReviewContact(namespace, minute(32)),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const job = a ?? b;
    if (!job) throw new Error("Missing contact assessment.");
    expect(job.researchFinishedAt).toEqual(minute(32));
    for (const invalid of [
      { ...preview, draft: { ...preview.draft, sessionId: "foreign" } },
      {
        ...preview,
        timing: { ...preview.timing, userQuote: "imagined deadline" },
      },
      {
        ...preview,
        evidence: { ...preview.evidence, quote: "invented figure" },
      },
      {
        ...preview,
        draft: {
          ...preview.draft,
          sourceUrls: [source.url.replace("000001", "000002")],
        },
      },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check independent invalid decisions against the same lease.
      await expect(
        finishPersonalReviewContact(job, invalid, minute(33))
      ).rejects.toThrow("owned origin");
    }
    expect(await finishPersonalReviewContact(job, preview, minute(33))).toBe(
      true
    );
    expect(await finishPersonalReviewContact(job, preview, minute(33))).toBe(
      false
    );
    expect(await claimPersonalReviewContact(namespace, minute(50))).toBeNull();
    expect(
      await database.select().from(schema.personalReviewRuns)
    ).toMatchObject([
      {
        contactDecision: preview,
        contactState: "decided",
        contactDecidedAt: minute(33),
      },
    ]);
    expect(await database.select().from(schema.webChatFindings)).toHaveLength(
      0
    );
    expect(
      await database.select().from(schema.webChatDeliveredTurns)
    ).toHaveLength(1);
  }
);

it("commits one original-thread message, deduplicates the same public facts, and keeps sent history independent of private memory", async () => {
  vi.mocked(canEnrollForReview).mockReturnValue(true);
  await database
    .insert(schema.webChatPilotEnrollments)
    .values({ ...scope, namespace, enrolledAt: minute(0) });
  const first = await finishResearchForContact();
  const job = await claimPersonalReviewContact(namespace, minute(33));
  if (!job) throw new Error("Expected eligible draft");
  expect(await finishPersonalReviewContact(job, preview, minute(33))).toBe(
    true
  );
  expect(await finishPersonalReviewContact(job, preview, minute(34))).toBe(
    false
  );
  const [row] = await database.select().from(schema.personalReviewRuns);
  if (!row) throw new Error("Expected decided review");
  await database.insert(schema.personalReviewRuns).values({
    ...row,
    id: undefined,
    dueAt: minute(34),
    researchKey: null,
    contactState: "pending",
    contactDecision: null,
    contactDecidedAt: null,
    contactAvailableAt: minute(34),
  });
  const replay = await claimPersonalReviewContact(namespace, minute(34));
  if (!replay) throw new Error("Expected second independently admitted run");
  expect(
    await finishPersonalReviewContact(
      replay,
      {
        ...preview,
        draft: { ...preview.draft, text: "Another wording for the same fact." },
      },
      minute(35)
    )
  ).toBe(true);
  const messages = await database
    .select()
    .from(schema.webChatReviewPublications);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    id: first.runId,
    namespace,
    ...scope,
    sessionId: session,
    originTurnId: "earnings",
    originMessageId: "earnings:user",
    text: preview.draft.text,
    sourceUrl: source.url,
    createdAt: minute(33),
    evidence: {
      baselineAnswer: staged.checkPlan.answerExcerpt,
      steps: [{ values: observed.steps[0]?.values }],
    },
  });
  expect(JSON.stringify(messages)).not.toContain(preview.reason);
  expect(messages[0]?.evidence.steps[0]).not.toHaveProperty("excerpts");

  const ratioResult: ReviewResearchResult = {
    ...observed,
    summary: "The ratio increased from 101% to 125%.",
    steps: observed.steps.map((step) => ({
      ...step,
      input: { ...step.input, cashMeasure: "conversion_ratio" },
      observation: "The ratio increased from 101% to 125%.",
      calculation: "125 / 100 > 101 / 100",
    })),
  };
  await database.insert(schema.personalReviewRuns).values({
    ...row,
    id: undefined,
    dueAt: minute(36),
    researchKey: null,
    researchResult: ratioResult,
    contactState: "pending",
    contactDecision: null,
    contactDecidedAt: null,
    contactAvailableAt: minute(36),
  });
  const ratio = await claimPersonalReviewContact(namespace, minute(36));
  if (!ratio) throw new Error("Expected a distinct ratio comparison");
  expect(
    await finishPersonalReviewContact(
      ratio,
      {
        ...preview,
        draft: {
          ...preview.draft,
          text: "The cash conversion ratio also rose.",
        },
        evidence: { stepIndex: 0, quote: "increased from 101% to 125%" },
      },
      minute(37)
    )
  ).toBe(true);
  await Database.db.transaction((tx) =>
    erasePersonalReviewHistory(tx, scope, key)
  );
  expect(await database.select().from(schema.personalReviewRuns)).toHaveLength(
    0
  );
  expect(
    await database.select().from(schema.webChatReviewPublications)
  ).toHaveLength(2);
  await database.delete(schema.chats);
  expect(
    await database.select().from(schema.webChatReviewPublications)
  ).toHaveLength(0);
});

it.each([
  "late",
  "different-deployment",
  "not-offered",
  "opted-out",
  "before-rejoin",
] as const)(
  "keeps the draft private when enrollment is %s at commit",
  async (mode) => {
    vi.mocked(canEnrollForReview).mockReturnValue(mode !== "not-offered");
    if (mode !== "late")
      await database.insert(schema.webChatPilotEnrollments).values({
        ...scope,
        namespace:
          mode === "different-deployment" ? "other-deployment" : namespace,
        enrolledAt: minute(0),
      });
    await finishResearchForContact();
    const job = await claimPersonalReviewContact(namespace, minute(33));
    if (!job) throw new Error("Expected eligible private draft");
    if (mode === "opted-out" || mode === "before-rejoin")
      await database.delete(schema.webChatPilotEnrollments);
    if (mode === "late" || mode === "before-rejoin")
      await database
        .insert(schema.webChatPilotEnrollments)
        .values({ ...scope, namespace, enrolledAt: minute(33) });
    expect(await finishPersonalReviewContact(job, preview, minute(34))).toBe(
      true
    );
    expect(
      await database.select().from(schema.webChatReviewPublications)
    ).toHaveLength(0);
  }
);

it("skips empty holds and historical research completed before contact admission existed", async () => {
  await finishResearchForContact(held);
  expect(await claimPersonalReviewContact(namespace, minute(32))).toBeNull();
  await database
    .update(schema.personalReviewRuns)
    .set({ researchResult: observed, researchFinishedAt: null });
  expect(await claimPersonalReviewContact(namespace, minute(33))).toBeNull();
});

it("sees later turns at claim time and discards an in-flight draft before reevaluating the latest exchange", async () => {
  vi.mocked(canEnrollForReview).mockReturnValue(true);
  await database
    .insert(schema.webChatPilotEnrollments)
    .values({ ...scope, namespace, enrolledAt: minute(0) });
  await finishResearchForContact();
  await addReceipt("newer", 33);
  const first = await claimPersonalReviewContact(namespace, minute(34));
  if (!first) throw new Error("Missing assessment after a later turn.");
  expect(first.context.turns[0]?.turnId).toBe("newer");
  await addReceipt("changed-again", 35);
  expect(await finishPersonalReviewContact(first, preview, minute(35))).toBe(
    false
  );
  const next = await claimPersonalReviewContact(namespace, minute(36));
  if (!next) throw new Error("Missing refreshed assessment.");
  expect(next.context.turns[0]?.turnId).toBe("changed-again");
  const close = {
    action: "close",
    reason: "The investor is done.",
    draft: null,
    timing: null,
    evidence: null,
  } as const;
  expect(await finishPersonalReviewContact(next, close, minute(37))).toBe(true);
  expect(await database.select().from(schema.personalReviewRuns)).toMatchObject(
    [{ contactDecision: close }]
  );
  expect(
    await database.select().from(schema.webChatReviewPublications)
  ).toHaveLength(0);
});

it("fences expired leases, retries transport failures and drops a result when its origin disappears", async () => {
  await finishResearchForContact();
  const failed = await claimPersonalReviewContact(namespace, minute(32));
  if (!failed) throw new Error("Missing assessment.");
  await failPersonalReviewContact(failed, minute(33));
  expect(await claimPersonalReviewContact(namespace, minute(37))).toBeNull();
  const abandoned = await claimPersonalReviewContact(namespace, minute(38));
  const reclaimed = await claimPersonalReviewContact(namespace, minute(43));
  if (!abandoned || !reclaimed) throw new Error("Missing retried assessment.");
  expect(
    await finishPersonalReviewContact(abandoned, preview, minute(43))
  ).toBe(false);
  await database.delete(schema.webChatDeliveredTurns);
  expect(
    await finishPersonalReviewContact(reclaimed, preview, minute(44))
  ).toBe(false);
  expect(await database.select().from(schema.personalReviewRuns)).toMatchObject(
    [{ contactDecision: null, contactState: "superseded" }]
  );
});

it("keeps a decision off a pending exchange and scrubs its research on forget", async () => {
  const job = await finishResearchForContact();
  await database.insert(schema.webChatDeliveredTurns).values({
    ...scope,
    namespace,
    scopeKey: key,
    sessionId: session,
    turnId: "pending:busy",
    originMessageIds: [],
    relatedNoteIds: [],
    question: "",
    answers: [],
    deliveredAt: minute(33),
  });
  expect(await claimPersonalReviewContact(namespace, minute(34))).toBeNull();
  expect(await database.select().from(schema.personalReviewRuns)).toMatchObject(
    [{ id: job.runId, contactDecision: null, contactState: "pending" }]
  );
  await Database.db.transaction((tx) =>
    erasePersonalReviewHistory(tx, scope, key)
  );
  expect(await claimPersonalReviewContact(namespace, minute(40))).toBeNull();
  expect(await database.select().from(schema.personalReviewRuns)).toHaveLength(
    0
  );
});

it("keeps an old unstaged proposal historical; a new staged check runs once and its private result returns to the next review", async () => {
  await enroll();
  await decideAt(31, decision);
  expect(await claimPersonalReviewResearch(namespace, minute(32))).toBeNull();
  await decideAt(1471, staged);
  expect(
    await claimPersonalReviewResearch("another deployment", minute(1471))
  ).toBeNull();
  const leases = await Promise.all([
    claimPersonalReviewResearch(namespace, minute(1471)),
    claimPersonalReviewResearch(namespace, minute(1471)),
  ]);
  expect(leases.filter(Boolean)).toHaveLength(1);
  const leased = leases.find((j) => j !== null);
  if (!leased) throw new Error("Missing staged check.");
  expect(leased.turn.turnId).toBe("earnings");
  await expect(
    finishPersonalReviewResearch(
      leased,
      { ...held, baseline: { ...held.baseline, turnId: "foreign" } },
      minute(1472)
    )
  ).rejects.toThrow("answer");
  expect(await finishPersonalReviewResearch(leased, held, minute(1472))).toBe(
    true
  );
  expect(await finishPersonalReviewResearch(leased, held, minute(1472))).toBe(
    false
  );
  const next = await claim(2911);
  const input = await preparePersonalReview(next, minute(2911));
  expect(input.context?.research?.[0]).toMatchObject({
    origin: staged.origin,
    result: held,
  });
  await finishPersonalReview(
    next,
    input,
    {
      ...staged,
      question: "Rewording of the same missing comparison.",
      method: "Read the same annual statement.",
    },
    minute(2911)
  );
  expect(await claimPersonalReviewResearch(namespace, minute(2911))).toBeNull();
  expect(await database.select().from(schema.webChatFindings)).toHaveLength(0);
});

it("reclaims a crashed worker and accepts a retried comparison after unrelated user activity", async () => {
  await enroll();
  await decideAt(31, staged);
  const stale = await claimPersonalReviewResearch(namespace, minute(31));
  if (!stale) throw new Error("Missing staged check.");
  const next = await claimPersonalReviewResearch(namespace, minute(36));
  if (!next) throw new Error("Missing replacement lease.");
  expect(next.runId).toBe(stale.runId);
  expect(await finishPersonalReviewResearch(stale, held, minute(36))).toBe(
    false
  );
  await failPersonalReviewResearch(next, minute(37));
  expect(await claimPersonalReviewResearch(namespace, minute(66))).toBeNull();
  const retried = await claimPersonalReviewResearch(namespace, minute(67));
  if (!retried) throw new Error("Missing retry.");
  await addReceipt("later-exchange", 68);
  expect(await finishPersonalReviewResearch(retried, held, minute(69))).toBe(
    true
  );
  expect(await database.select().from(schema.personalReviewRuns)).toMatchObject(
    [{ researchState: "held", researchResult: held }]
  );
});

it("retains independently queued questions and checks subsequent turns beyond the discovery window", async () => {
  await enroll();
  const job = await claim(31);
  const prepared = await preparePersonalReview(job, minute(31));
  const second = {
    ...staged,
    question: "Was a previously missing filing submitted?",
    checkPlan: {
      ...staged.checkPlan,
      kind: "other" as const,
      firstComparison: "Read the new filing.",
    },
  };
  expect(
    await finishReviewBatch(job, prepared, [staged, second, second], minute(31))
  ).toBe(true);
  await recordWebChatDeliveredTurns(
    namespace,
    scope,
    key,
    session,
    Array.from({ length: 21 }, (_, i) => ({
      turnId: "later-" + String(i),
      originMessageIds: ["message:later-" + String(i)],
      relatedNoteIds: [],
      question:
        i === 0
          ? "Stop checking cash flow."
          : "How did the oil price change today?",
      answers: ["Here is today's update."],
      deliveredAt: minute(32 + i),
    }))
  );
  const cash = await claimPersonalReviewResearch(namespace, minute(54));
  if (!cash) throw new Error("Missing first candidate");
  expect(cash.decision.question).toBe(staged.question);
  expect(
    cash.context.turns.some((t) => t.question === "Stop checking cash flow.")
  ).toBe(true);
  expect(await claimPersonalReviewResearch(namespace, minute(54))).toBeNull();
  const closed = {
    action: "close",
    reason: "The user withdrew the cash check.",
    draft: null,
    timing: null,
    evidence: null,
  } as const;
  await finishPersonalReviewResearch(cash, closed, minute(54));
  const filing = await claimPersonalReviewResearch(namespace, minute(55));
  if (!filing) throw new Error("Missing independent filing check.");
  expect(filing.turn.turnId).toBe("earnings");
  expect(filing.decision.question).toBe(second.question);
  await finishPersonalReviewResearch(filing, observed, minute(55));
  const contact = await claimPersonalReviewContact(namespace, minute(56));
  expect(contact?.turn.turnId).toBe("earnings");
  expect(contact?.context.turns[0]?.turnId).toBe("later-20");
  expect(await claimPersonalReviewResearch(namespace, minute(56))).toBeNull();
  expect(await database.select().from(schema.personalReviewRuns)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: cash.runId, contactDecision: closed }),
      expect.objectContaining({ researchState: "duplicate" }),
    ])
  );
});

it("closes only the named question before contact even when a sibling shares its original message", async () => {
  await enroll();
  const second = {
    ...staged,
    question: "Has the supplier signed the order?",
    checkPlan: {
      ...staged.checkPlan,
      kind: "other" as const,
      firstComparison: "Look up the supplier contract.",
    },
  };
  const review = await claim(31);
  await finishReviewBatch(
    review,
    await preparePersonalReview(review, minute(31)),
    [staged, second],
    minute(31)
  );
  const first = await claimPersonalReviewResearch(namespace, minute(32));
  if (!first) throw new Error("Missing first check.");
  await finishPersonalReviewResearch(first, observed, minute(32));
  await decideAt(1471, {
    action: "close",
    origin: staged.origin,
    question: staged.question,
    reason: "Already answered.",
  });
  expect(await claimPersonalReviewContact(namespace, minute(1472))).toBeNull();
  const sibling = await claimPersonalReviewResearch(namespace, minute(1472));
  expect(sibling?.decision.question).toBe(second.question);
});

it("invalidates a queued comparison on later closure even when the original delivered evidence is unchanged", async () => {
  await enroll();
  await decideAt(31, staged);
  await decideAt(1471, {
    action: "close",
    origin: staged.origin,
    reason: "Later re-evaluation closed this question.",
  });
  expect(await claimPersonalReviewResearch(namespace, minute(1471))).toBeNull();
  expect(
    (await database.select().from(schema.personalReviewRuns)).find(
      (r) => r.decision.action === "investigate"
    )?.researchState
  ).toBe("superseded");
});

it("checks another cash account only after the first branch reached a bridge with missing evidence", async () => {
  const proposal = (check: string) => ({
    ...staged,
    checkPlan: {
      ...staged.checkPlan,
      followUp: {
        kind: "cash_bridge_if_profit_rises_while_cash_falls" as const,
        when: "Profit grew and operating cash fell.",
        check,
      },
    },
  });
  await enroll();
  await decideAt(31, proposal("Look up receivables."));
  const first = await claimPersonalReviewResearch(namespace, minute(31));
  if (!first) throw new Error("Missing receivables check.");
  const evidence: ReviewResearchResult["steps"][number] = {
    tool: "filing_comparison",
    input: {
      company: "Test company",
      fiscalYear: 2024,
      kind: "cash_conversion",
      period: "annual",
      cashMeasure: "growth_direction",
      pricingScope: null,
      asOf: first.reviewedAt.toISOString(),
    },
    source: null,
    excerpts: [],
    values: [],
    calculation: null,
    observation: "Operating profit grew and operating cash fell.",
  };
  const original = {
    ...held,
    steps: [
      evidence,
      {
        ...evidence,
        tool: "cash_flow_bridge" as const,
        input: { ...evidence.input, focus: "receivables" as const },
        observation: "The receivables adjustment was not disclosed.",
      },
    ],
  };
  expect(await finishPersonalReviewResearch(first, original, minute(32))).toBe(
    true
  );
  await decideAt(1471, proposal("매출채권 조정액을 확인한다."));
  expect(await claimPersonalReviewResearch(namespace, minute(1471))).toBeNull();
  await decideAt(2911, proposal("Read the inventory cash adjustment."));
  const next = await claimPersonalReviewResearch(namespace, minute(2911));
  expect(next?.decision.checkPlan.followUp?.check).toBe(
    "Read the inventory cash adjustment."
  );
  await decideAt(4351, proposal("Read the trade payables adjustment."));
  expect(
    (await database.select().from(schema.personalReviewRuns)).filter(
      (r) => r.researchState === "duplicate"
    )
  ).toHaveLength(2);
});

it("does not reopen the same first comparison for another account after a first-stage hold", async () => {
  const proposal = (check: string) => ({
    ...staged,
    checkPlan: {
      ...staged.checkPlan,
      followUp: {
        kind: "cash_bridge_if_profit_rises_while_cash_falls" as const,
        when: "First comparison diverges.",
        check,
      },
    },
  });
  await enroll();
  await decideAt(31, proposal("Read receivables."));
  const first = await claimPersonalReviewResearch(namespace, minute(31));
  if (!first) throw new Error("Missing first check.");
  await finishPersonalReviewResearch(first, held, minute(32));
  await decideAt(1471, proposal("Read inventory."));
  expect(await claimPersonalReviewResearch(namespace, minute(1471))).toBeNull();
});

it("distinguishes cash direction from its conversion ratio, serializes pending checks per investor and fences a forgotten lease", async () => {
  await enroll();
  await decideAt(31, staged);
  await decideAt(1471, {
    ...staged,
    checkPlan: { ...staged.checkPlan, cashMeasure: "conversion_ratio" },
  });
  const first = await claimPersonalReviewResearch(namespace, minute(1472));
  if (!first) throw new Error("Missing first measure.");
  expect(await claimPersonalReviewResearch(namespace, minute(1472))).toBeNull();
  expect(await finishPersonalReviewResearch(first, held, minute(1473))).toBe(
    true
  );
  const second = await claimPersonalReviewResearch(namespace, minute(1473));
  if (!second) throw new Error("Missing second measure.");
  expect(second.decision.checkPlan.cashMeasure).not.toBe(
    first.decision.checkPlan.cashMeasure
  );
  await Database.db.transaction((tx) =>
    erasePersonalReviewHistory(tx, scope, key)
  );
  expect(await finishPersonalReviewResearch(second, held, minute(1474))).toBe(
    false
  );
  expect(await database.select().from(schema.personalReviewRuns)).toHaveLength(
    0
  );
});

it("runs after quiet and again on the following day with identical data, keeping one private decision per due time", async () => {
  await enroll();
  await registerPersonalReviewScope(namespace, scope, key, session, minute(24));
  expect(await claimPersonalReview(namespace, minute(30))).toBeNull();
  expect(await claimPersonalReview("other", minute(32))).toBeNull();
  const [a, b] = await Promise.all([
    claimPersonalReview(namespace, minute(32)),
    claimPersonalReview(namespace, minute(32)),
  ]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const job = a ?? b;
  if (!job) throw new Error("No due review");
  const prepared = await preparePersonalReview(job, minute(32));
  expect(prepared.context?.turns[0]?.sessionId).toBe(session);
  expect(await finishPersonalReview(job, prepared, decision, minute(33))).toBe(
    true
  );
  expect(await finishPersonalReview(job, prepared, decision, minute(33))).toBe(
    false
  );
  const history = await database.select().from(schema.personalReviewRuns);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    scopeKey: key,
    reason: "quiet",
    decision,
    evidenceRefs: {
      turns: [
        {
          sessionId: session,
          turnId: "earnings",
          sourceIds: ["message:earnings"],
        },
      ],
    },
  });
  expect(await claimPersonalReview(namespace, minute(33 + 1439))).toBeNull();
  const tomorrow = await claim(33 + 1440);
  expect(tomorrow.reason).toBe("periodic");
  expect(
    (await preparePersonalReview(tomorrow, minute(33 + 1440))).context?.previous
  ).toContainEqual(decision);
  expect(await claimPersonalReview(namespace, minute(31 * 1440))).toBeNull();
  expect(await database.select().from(schema.webChatFindings)).toHaveLength(0);
});

it("fences newer activity, recomputes the input, validates origin, and scrubs derived history on withdrawal", async () => {
  await enroll();
  const job = await claim(31);
  const prepared = await preparePersonalReview(job, minute(31));
  await addReceipt("corrected", 32);
  expect(await finishPersonalReview(job, prepared, decision, minute(33))).toBe(
    false
  );
  expect(await claimPersonalReview(namespace, minute(61))).toBeNull();
  const newer = await claim(62);
  const input = await preparePersonalReview(newer, minute(62));
  await expect(
    finishPersonalReview(
      newer,
      input,
      { ...decision, origin: { sessionId: "foreign", turnId: "earnings" } },
      minute(63)
    )
  ).rejects.toThrow("origin");
  // Even an evidence removal which does not change the timer fences a stale decision.
  await database.delete(schema.webChatDeliveredTurns);
  expect(await finishPersonalReview(newer, input, decision, minute(63))).toBe(
    false
  );
  expect(await database.select().from(schema.personalReviewRuns)).toHaveLength(
    0
  );
  await addReceipt("earnings", 64);
  const final = await claim(94);
  expect(
    await finishPersonalReview(
      final,
      await preparePersonalReview(final, minute(94)),
      decision,
      minute(94)
    )
  ).toBe(true);
  await Database.db.transaction((tx) =>
    erasePersonalReviewHistory(tx, scope, key)
  );
  expect(await database.select().from(schema.personalReviewRuns)).toHaveLength(
    0
  );
});

it("reclaims a crashed run, backs off errors and keeps the original due instant across retries", async () => {
  await enroll();
  const abandoned = await claim(32);
  expect(await claimPersonalReview(namespace, minute(36))).toBeNull();
  const retried = await claim(37);
  expect(retried.leaseToken).not.toBe(abandoned.leaseToken);
  expect(retried.dueAt).toEqual(abandoned.dueAt);
  await failPersonalReview(abandoned, minute(38));
  await failPersonalReview(retried, minute(38));
  expect(await claimPersonalReview(namespace, minute(67))).toBeNull();
  expect((await claim(68)).dueAt).toEqual(abandoned.dueAt);
});

it("requires a genuinely owned WebChat to register", async () => {
  const other = { workspaceId: "w", userId: "bob" };
  await ensureScope(other);
  await registerPersonalReviewScope(namespace, other, key, session, minute(0));
  await claimSession(scope, "worker-session");
  await registerPersonalReviewScope(
    namespace,
    scope,
    key,
    "worker-session",
    minute(0)
  );
  expect(
    await database.select().from(schema.personalReviewScopes)
  ).toHaveLength(0);
});

it("backfills a previously active WebChat owner from retained answers without requiring a new message", async () => {
  await enroll();
  await database.delete(schema.personalReviewScopes);
  const migration = await readFile(
    new URL("../migrations/0024_personal_reviews.sql", import.meta.url),
    "utf8"
  );
  const backfill = migration.split("--> statement-breakpoint").at(-1);
  if (!backfill) throw new Error("Missing review migration backfill.");
  await client.exec(backfill);
  await client.exec(backfill);
  const job = await claim(31);
  expect(job.scope).toEqual(scope);
  expect(
    (await preparePersonalReview(job, minute(31))).context?.turns
  ).toHaveLength(1);
  expect(
    await database.select().from(schema.personalReviewScopes)
  ).toHaveLength(1);
});

it("drains more than a session's retention window, retries atomically, and admits a genuinely late receipt once", async () => {
  await registerPersonalReviewScope(namespace, scope, key, session, minute(0));
  const receipts = Array.from({ length: 35 }, (_, i) => {
    const id = "turn-" + String(i).padStart(2, "0");
    return {
      turnId: id,
      originMessageIds: ["message:" + id],
      relatedNoteIds: [],
      question: "Check the public filing for " + id,
      answers: ["The document is pending."],
      deliveredAt: new Date(minute(1).getTime() + Math.floor(i / 2)),
    };
  });
  await recordWebChatDeliveredTurns(
    namespace,
    scope,
    key,
    session,
    receipts.toReversed()
  );
  const wait = {
    action: "wait",
    origin: null,
    reason: "No filing yet.",
    condition: "A new filing.",
  } as const;
  const firstJob = await claim(32);
  const firstBatch = await preparePersonalReview(firstJob, minute(32));
  await expect(
    finishReviewBatch(
      firstJob,
      firstBatch,
      [
        wait,
        {
          ...decision,
          origin: { sessionId: "foreign", turnId: "unknown" },
        },
      ],
      minute(32)
    )
  ).rejects.toThrow("origin");
  const progress = await database.select().from(schema.personalReviewedTurns);
  expect(progress).toHaveLength(0);
  expect(firstBatch.context?.turns.map((t) => t.turnId)).toEqual(
    receipts.map((r) => r.turnId)
  );
  expect(
    await finishReviewBatch(firstJob, firstBatch, [wait], minute(32))
  ).toBe(true);
  expect(
    await finishReviewBatch(firstJob, firstBatch, [wait], minute(32))
  ).toBe(false);
  expect(
    await database.select().from(schema.personalReviewedTurns)
  ).toHaveLength(35);
  expect(
    await database.select().from(schema.webChatDeliveredTurns)
  ).toHaveLength(24);
  expect(await claimPersonalReview(namespace, minute(37))).toBeNull();
  const first = receipts[0];
  if (!first) throw new Error("Missing fixture");
  await recordWebChatDeliveredTurns(namespace, scope, key, session, [
    first,
    {
      ...first,
      turnId: "late",
      originMessageIds: ["message:late"],
      deliveredAt: minute(0),
    },
  ]);
  const late = await claim(70);
  const input = await preparePersonalReview(late, minute(70));
  expect(input.context?.turns.map((t) => t.turnId)).toEqual(["late"]);
  await finishReviewBatch(late, input, [wait], minute(70));
  expect(
    await database.select().from(schema.personalReviewedTurns)
  ).toHaveLength(36);
});

it("splits long complete exchanges to fit the reviewer input budget", async () => {
  await registerPersonalReviewScope(namespace, scope, key, session, minute(0));
  const answer = "The filing contains a complete answer. "
    .repeat(130)
    .slice(0, 4_600);
  await recordWebChatDeliveredTurns(
    namespace,
    scope,
    key,
    session,
    Array.from({ length: 18 }, (_, i) => ({
      turnId: String(i),
      originMessageIds: ["message:" + String(i)],
      relatedNoteIds: [],
      question: "What was reported?",
      answers: [answer],
      deliveredAt: minute(1 + i),
    }))
  );
  const job = await claim(48);
  const batch = await preparePersonalReview(job, minute(48));
  expect(batch.context?.turns.map((t) => t.turnId)).toEqual(
    Array.from({ length: 13 }, (_, i) => String(i))
  );
  expect(batch.context?.turns.every((t) => t.answers[0] === answer)).toBe(true);
  await finishReviewBatch(
    job,
    batch,
    [
      {
        action: "wait",
        origin: null,
        reason: "Await news",
        condition: "New data",
      },
    ],
    minute(48)
  );
  const next = await claim(49);
  expect(
    (await preparePersonalReview(next, minute(49))).context?.turns.map(
      (t) => t.turnId
    )
  ).toEqual(["13", "14", "15", "16", "17"]);
});

it("retries a busy page and fences an earlier conversation behind a newer opaque page", async () => {
  await enroll();
  const job = await claim(31);
  await database.insert(schema.webChatDeliveredTurns).values({
    ...scope,
    scopeKey: key,
    namespace,
    sessionId: session,
    turnId: "pending:new",
    originMessageIds: [],
    relatedNoteIds: [],
    question: "",
    answers: [],
    deliveredAt: minute(30),
  });
  const pending = await preparePersonalReview(job, minute(31));
  expect(pending.context).toBeNull();
  expect(await finishReviewBatch(job, pending, null, minute(31))).toBe(false);
  expect(
    await database.select().from(schema.personalReviewedTurns)
  ).toHaveLength(0);
  const clear = await claim(61);
  const expired = await preparePersonalReview(clear, minute(61));
  expect(expired.context).toBeNull();
  expect(await finishReviewBatch(clear, expired, null, minute(61))).toBe(true);
  expect(await database.select().from(schema.personalReviewRuns)).toHaveLength(
    0
  );
  await addReceipt("new", 62);
  const retry = await claim(92);
  expect(
    (await preparePersonalReview(retry, minute(92))).context?.turns.map(
      (t) => t.turnId
    )
  ).toEqual(["new"]);
});

it("backfills only retained receipt identities recorded by earlier reviews", async () => {
  await enroll();
  await decideAt(31, staged);
  await addReceipt("unread", 32);
  await database.delete(schema.personalReviewedTurns);
  const migration = await readFile(
    new URL(
      "../migrations/0051_review_discovery_progress.sql",
      import.meta.url
    ),
    "utf8"
  );
  const statement = migration.split("--> statement-breakpoint").at(-1);
  if (!statement) throw new Error("Missing backfill");
  await client.exec(statement);
  await client.exec(statement);
  expect(
    await database
      .select({ id: schema.personalReviewedTurns.turnId })
      .from(schema.personalReviewedTurns)
  ).toEqual([{ id: "earnings" }]);
  const next = await claim(62);
  expect(
    (await preparePersonalReview(next, minute(62))).context?.turns.map(
      (t) => t.turnId
    )
  ).toEqual(["unread"]);
});

it("preserves an admitted question and a later withdrawal while discovery drains and prunes", async () => {
  await finishResearchForContact();
  const messages = Array.from({ length: 32 }, (_, i) => ({
    turnId: "new-subject-" + String(i),
    originMessageIds: ["message:new-subject-" + String(i)],
    relatedNoteIds: [],
    question:
      i === 0
        ? "Stop the earnings investigation."
        : "What changed in oil prices?",
    answers: ["Understood."],
    deliveredAt: minute(34 + i),
  }));
  await recordWebChatDeliveredTurns(namespace, scope, key, session, messages);
  const wait = {
    action: "wait",
    origin: null,
    reason: "No new check",
    condition: "New filing",
  } as const;
  const job = await claim(96);
  const prepared = await preparePersonalReview(job, minute(96));
  expect(prepared.context?.turns).toHaveLength(32);
  await finishReviewBatch(job, prepared, [wait], minute(96));
  const contact = await claimPersonalReviewContact(namespace, minute(100));
  expect(contact?.turn.turnId).toBe("earnings");
  expect(contact?.context.turns.map((t) => t.question)).toContain(
    messages[0]?.question
  );
});

it("does not manufacture new candidates on a daily tick after an untargeted wait", async () => {
  await enroll();
  await decideAt(31, {
    action: "wait",
    origin: null,
    reason: "Nothing to investigate",
    condition: "Another question",
  });
  const tick = await claim(1471);
  expect((await preparePersonalReview(tick, minute(1471))).context).toBeNull();
});
