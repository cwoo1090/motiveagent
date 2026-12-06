import type * as EveTools from "eve/tools";
import type * as FilingSearch from "@agent/lib/filings/opendart-search";
import { beforeEach, expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import {
  evidenceRefPrefix,
  readEvidenceReferences,
} from "@agent/lib/evidence-references";
import { filingPassageGap } from "@agent/lib/filings/passage-runs";
import filingTools from "@agent/tools/filings";
import {
  documentReadBySearch,
  filingDocumentSchema,
} from "@agent/lib/filings/filing-evidence";
import { lookupRetainedDartDocument } from "@agent/lib/filings/retained-dart-document";
import { readOpenDartDocument } from "@agent/lib/filings/opendart-document";
import { searchDartFilings } from "@agent/lib/filings/opendart-search";
import { z } from "zod";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);
const config = vi.hoisted(() => ({ DART_API_KEY: "" }));
vi.mock("@shared/environment", () => ({
  env: config,
  readTelegramPilotEnv: () => ({ TELEGRAM_ALLOWED_USER_IDS: ["123"] }),
}));
vi.mock("@agent/lib/filings/retained-dart-document", () => ({
  lookupRetainedDartDocument: vi.fn<typeof lookupRetainedDartDocument>(),
}));
vi.mock("@agent/lib/filings/opendart-document", () => ({
  readOpenDartDocument: vi.fn<typeof readOpenDartDocument>(),
}));
vi.mock("@agent/lib/filings/opendart-search", async (load) => ({
  ...(await load<typeof FilingSearch>()),
  searchDartFilings: vi.fn<typeof searchDartFilings>(),
}));

const caller = {
  principalId: "investor",
  principalType: "user",
  authenticator: "authjs",
  attributes: {},
};
const web = dynamicContextFor({ auth: { current: caller, initiator: caller } });
beforeEach(() => {
  vi.resetAllMocks();
  config.DART_API_KEY = "configured-for-test";
});

it("advertises filing tools for explicit filing questions and defers them in general WebChat", async () => {
  const ordinary = await evaluateDynamic(filingTools, web);
  expect(dynamicTool(ordinary, "search_filings").deferred).toBe(true);
  const focused = await evaluateDynamic(filingTools, {
    ...web,
    turn: {
      id: "t",
      status: "running",
      input: [{ kind: "text", text: "이 회사의 공급계약 정정공시를 찾아줘" }],
    },
  });
  expect(dynamicTool(focused, "read_filing").deferred).not.toBe(true);
  config.DART_API_KEY = "";
  expect(await evaluateDynamic(filingTools, web)).toBeNull();
});

it("offers official filings only to authorized direct Telegram users and correctly bound scheduled recipients", async () => {
  const owner = accessScopeForUser("telegram:123");
  const principal = {
    ...caller,
    principalId: owner.userId,
    authenticator: "telegram-pilot",
    attributes: {
      workspaceId: owner.workspaceId,
      conversationChannel: "telegram",
    },
  };
  const direct = {
    ...dynamicContextFor({
      channel: { kind: "channel:telegram", metadata: {} },
      auth: { current: principal, initiator: principal },
    }),
    turn: {
      id: "t",
      status: "running" as const,
      input: [{ kind: "text" as const, text: "삼성전자 공시를 확인해줘" }],
    },
  };
  expect(
    dynamicTool(await evaluateDynamic(filingTools, direct), "read_filing")
  ).toBeDefined();
  const foreign = { ...principal, principalId: "telegram:456" };
  expect(
    await evaluateDynamic(filingTools, {
      ...direct,
      session: {
        ...direct.session,
        auth: { current: foreign, initiator: foreign },
      },
    })
  ).toBeNull();
  const worker = {
    ...principal,
    authenticator: "scheduled-worker",
    attributes: {
      ...principal.attributes,
      conversationId: "123",
      scheduledRunId: "00000000-0000-4000-8000-000000000001",
      scheduledRunLeaseToken: "00000000-0000-4000-8000-000000000002",
    },
  };
  const schedule = dynamicContextFor({
    channel: { kind: "channel:scheduled-run", metadata: {} },
    auth: { current: worker, initiator: worker },
  });
  expect(
    dynamicTool(await evaluateDynamic(filingTools, schedule), "search_filings")
  ).toBeDefined();
  const answer = {
    ...worker,
    authenticator: "scheduled-input",
    issuer: "open-instinct",
    attributes: {
      workspaceId: worker.attributes.workspaceId,
      conversationChannel: "telegram",
      conversationId: "123",
      scheduledRunId: worker.attributes.scheduledRunId,
    },
  };
  const resumed = {
    ...schedule,
    session: {
      ...schedule.session,
      auth: { current: answer, initiator: worker },
    },
  };
  expect(
    dynamicTool(await evaluateDynamic(filingTools, resumed), "read_filing")
  ).toBeDefined();
  const replayed = {
    ...answer,
    attributes: {
      ...answer.attributes,
      scheduledRunId: "00000000-0000-4000-8000-000000000004",
    },
  };
  expect(
    await evaluateDynamic(filingTools, {
      ...resumed,
      session: {
        ...resumed.session,
        auth: { current: replayed, initiator: worker },
      },
    })
  ).toBeNull();
  const stranger = {
    ...worker,
    attributes: { ...worker.attributes, conversationId: "456" },
  };
  expect(
    await evaluateDynamic(filingTools, {
      ...schedule,
      session: {
        ...schedule.session,
        auth: { current: stranger, initiator: stranger },
      },
    })
  ).toBeNull();
});

it("serves a retained official passage to its worker and binds the actual task revision", async () => {
  const worker = {
    ...caller,
    authenticator: "chat-task-worker",
    attributes: {
      chatTaskId: "task-9",
      chatTaskRevision: "3",
      conversationChannel: "eve",
    },
  };
  const auth = { current: worker, initiator: worker };
  const tools = await evaluateDynamic(
    filingTools,
    dynamicContextFor({
      auth,
      channel: { kind: "channel:chat-task", metadata: {} },
    })
  );
  const receiptId = "20261130900352";
  const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
  const page = {
    receiptId,
    url,
    documentUrl: url,
    retrievedAt: "2026-12-01T00:00:00Z",
    source: "dart_viewer" as const,
    passages: [
      "공시 참고사항\n기간 | 단위: 백만원\n계약금액 | 50 | 40\n비고" +
        filingPassageGap +
        "공시 참고사항\n계약 종료일 2026년 12월 18일",
    ],
    truncated: true,
  };
  vi.mocked(lookupRetainedDartDocument).mockResolvedValueOnce(page);
  const reader = dynamicTool(tools, "read_filing");
  const execution = toolContextFor({ auth });
  const result = await reader.execute(
    { receiptId, focus: "종료일" },
    execution
  );
  const prefix = evidenceRefPrefix(execution.session.id, execution.callId);
  const refs = readEvidenceReferences(
    execution.session.id,
    execution.callId,
    url,
    filingDocumentSchema.parse(result).evidence
  );
  expect(refs).toEqual([
    {
      ref: prefix + "1",
      url,
      passage: "공시 참고사항\n기간 | 단위: 백만원\n계약금액 | 50 | 40\n비고",
    },
    {
      ref: prefix + "2",
      url,
      passage: "공시 참고사항\n계약 종료일 2026년 12월 18일",
    },
  ]);
  expect(await reader.toModelOutput?.(result)).toMatchObject({
    value: {
      evidence_refs: [[prefix + "1", prefix + "2"]],
      passages: page.passages,
    },
  });
  const visible = await reader.toModelOutput?.(result);
  expect(visible).toHaveProperty("value.evidence_ref_anchors", {
    [prefix + "1"]: "계약금액 | 50 | 40",
    [prefix + "2"]: "계약 종료일 2026년 12월 18일",
  });
  expect(result).toMatchObject({
    ...page,
    fetchScope: { taskId: "task-9", revision: "3" },
  });
  expect(readOpenDartDocument).not.toHaveBeenCalled();
});

it("reads an unambiguous search hit inline while preserving a negative focus match; a paginated list never fetches a document", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(filingTools, web),
    "search_filings"
  );
  const receiptId = "20261130900352";
  const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
  const item = {
    receiptId,
    url,
    issuer: "디바이스",
    title: "정정공시",
    filingDate: "2026-11-30",
    corpCode: "00000001",
  };
  const list = {
    status: "ok" as const,
    items: [item],
    page: 1,
    totalCount: 1,
    totalPages: 1,
    nextPage: null,
  };
  const request = {
    company: "디바이스",
    startDate: "2026-11-30",
    endDate: "2026-11-30",
    readFocus: "영업이익",
  };
  vi.mocked(searchDartFilings)
    .mockResolvedValueOnce(list)
    .mockResolvedValueOnce({
      ...list,
      totalCount: 2,
      totalPages: 2,
      nextPage: 2,
    });
  vi.mocked(lookupRetainedDartDocument).mockResolvedValue(null);
  vi.mocked(readOpenDartDocument).mockResolvedValueOnce({
    receiptId,
    url,
    documentUrl: url,
    source: "opendart",
    retrievedAt: "2026-12-01T00:00:00Z",
    matchedFocus: false,
    truncated: true,
    passages: ["계약 종료일 2026년 12월 18일"],
  });
  const scoped = {
    ...caller,
    authenticator: "chat-task-worker",
    attributes: { chatTaskId: "search-task", chatTaskRevision: "2" },
  };
  const execution = toolContextFor({
    auth: { current: scoped, initiator: scoped },
  });
  const hit = await tool.execute(request, execution);
  expect(await tool.toModelOutput?.(hit)).toMatchObject({
    value: {
      document: {
        evidence_refs: [
          [evidenceRefPrefix(execution.session.id, execution.callId) + "1"],
        ],
      },
    },
  });
  expect(hit).toMatchObject({ document: { receiptId, matchedFocus: false } });
  expect(JSON.stringify(await tool.toModelOutput?.(hit))).toContain(
    '"matchedFocus":false'
  );
  const multiple = await tool.execute(
    { ...request, pageSize: 1 },
    toolContextFor()
  );
  expect(multiple).not.toHaveProperty("document");
  expect(readOpenDartDocument).toHaveBeenCalledTimes(1);
});

it("reads several independent needs on one unique receipt and preserves their evidence references", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(filingTools, web),
    "search_filings"
  );
  const receiptId = "20261130900352";
  const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
  const questions = ["원금 상환일", "약정 이자율", "실제 입금 확인"];
  const request = {
    company: "예시",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    questions,
  };
  const page = {
    receiptId,
    url,
    documentUrl: url,
    retrievedAt: "2026-12-01T00:00:00Z",
    source: "opendart" as const,
    matchedFocus: false,
    truncated: true,
    passages: ["상환일 | 2027년 5월 31일", "약정 이자율 | 연 2%"],
    questionMatches: questions.map((question, index) => ({
      question,
      passageIndexes: index < 2 ? [index] : [],
    })),
  };
  vi.mocked(searchDartFilings).mockResolvedValueOnce({
    status: "ok",
    items: [
      {
        receiptId,
        url,
        issuer: "예시",
        title: "약정 공시",
        filingDate: "2026-11-30",
        corpCode: "00000001",
      },
    ],
    page: 1,
    totalCount: 1,
    totalPages: 1,
    nextPage: null,
  });
  vi.mocked(lookupRetainedDartDocument).mockResolvedValue(null);
  vi.mocked(readOpenDartDocument).mockResolvedValueOnce(page);
  const result = await tool.execute(request, toolContextFor());
  expect(readOpenDartDocument).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ receiptId, questions })
  );
  const output = z.json().parse(result);
  expect(documentReadBySearch(request, output)).toEqual({
    ...page,
    filingDate: "2026-11-30",
  });
  expect(
    documentReadBySearch({ ...request, questions: ["다른 질문"] }, output)
  ).toBeNull();
  expect(JSON.stringify(await tool.toModelOutput?.(result))).toContain(
    '"passageIndexes":[]'
  );
  expect(
    filingDocumentSchema.safeParse({
      ...page,
      questionMatches: [{ question: questions[0], passageIndexes: [2] }],
    }).success
  ).toBe(false);
});
