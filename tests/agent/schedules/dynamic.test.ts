import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  issueTelegramInvitation,
  redeemTelegramInvitation,
} from "@db/services/telegram-invitations";
import {
  SessionNotActiveError,
  type Delivery,
  type Session,
} from "eve/sessions";
import { accessScopeForUser } from "@shared/identity/access-scope";
import type { ScheduleHandlerArgs, ScheduleToFn } from "eve/schedules";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  beginTelegramReportPart,
  confirmTelegramReportPart,
  suppressUncertainTelegramReport,
  claimReadyScheduledAgentRuns,
  claimScheduledReport,
  finalizeScheduledReport,
  listRecoverableScheduledReports,
  materializeDueScheduledAgentRuns,
  releaseScheduledAgentRun,
  releaseScheduledReport,
  setScheduledRunSession,
} from "@db/services/scheduled-agent-jobs";

vi.mock("@agent/lib/telegram/comparison-photo", () => ({
  recoverTelegramComparisonPhotos: vi
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined),
}));
const services = vi.hoisted(() => ({
  beginPart: vi.fn<typeof beginTelegramReportPart>(),
  confirmPart: vi.fn<typeof confirmTelegramReportPart>(),
  suppressUncertain: vi.fn<typeof suppressUncertainTelegramReport>(),
  claimReports: vi.fn<typeof claimScheduledReport>(),
  claimRuns: vi.fn<typeof claimReadyScheduledAgentRuns>(),
  finalizeReport: vi.fn<typeof finalizeScheduledReport>(),
  listReports: vi.fn<typeof listRecoverableScheduledReports>(),
  materialize: vi.fn<typeof materializeDueScheduledAgentRuns>(),
  releaseReport: vi.fn<typeof releaseScheduledReport>(),
  releaseRun: vi.fn<typeof releaseScheduledAgentRun>(),
  setSession: vi.fn<typeof setScheduledRunSession>(),
}));
const requests = vi.hoisted(() => ({
  report: vi.fn<(runId: string) => Promise<void>>(),
}));

vi.mock("@db/services/scheduled-agent-jobs", () => ({
  beginTelegramReportPart: services.beginPart,
  confirmTelegramReportPart: services.confirmPart,
  suppressUncertainTelegramReport: services.suppressUncertain,
  claimReadyScheduledAgentRuns: services.claimRuns,
  claimScheduledReport: services.claimReports,
  finalizeScheduledReport: services.finalizeReport,
  listRecoverableScheduledReports: services.listReports,
  materializeDueScheduledAgentRuns: services.materialize,
  releaseScheduledAgentRun: services.releaseRun,
  releaseScheduledReport: services.releaseReport,
  setScheduledRunSession: services.setSession,
}));
vi.mock("@agent/lib/recover-telegram-tasks", () => ({
  recoverTelegramTasks: vi
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined),
}));
vi.mock("@agent/channels/linq", () => ({ default: { channel: "linq" } }));
vi.mock("@agent/lib/schedules/request", () => ({
  postScheduledReport: requests.report,
}));
vi.mock("@agent/channels/scheduled-run", () => ({
  default: { channel: "scheduled-run" },
}));

import dynamicSchedule from "@agent/schedules/dynamic";
import { dispatchScheduledReport } from "@agent/lib/schedules/report";

describe("dynamic schedule dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    services.materialize.mockResolvedValue([]);
    services.listReports.mockResolvedValue([]);
    services.claimRuns.mockResolvedValue([]);
    services.releaseRun.mockResolvedValue("queued");
    services.setSession.mockResolvedValue(true);
    requests.report.mockResolvedValue();
  });

  it("hands due work directly to the scheduled-run channel", async () => {
    const claim = scheduledClaim();
    services.claimRuns.mockResolvedValue([claim]);
    const send = vi
      .fn<ReturnType<ScheduleToFn>["send"]>()
      .mockResolvedValue(acceptedDelivery());
    const to = vi.fn<ScheduleToFn>(() => ({ send }));

    await runSchedule(to);

    expect(to).toHaveBeenCalledWith(expect.anything(), {
      restart: false,
      runId: claim.run.id,
    });
    expect(send.mock.calls[0]?.[0]).toContain("Task: Watch the price.");
    expect(send.mock.calls[0]?.[1].auth?.authenticator).toBe(
      "scheduled-worker"
    );
    expect(services.setSession).toHaveBeenCalledExactlyOnceWith(
      claim.run.id,
      claim.run.leaseToken,
      "worker-session"
    );
    expect(services.claimRuns).toHaveBeenCalledWith(
      expect.objectContaining({ leaseForMs: 300_000 })
    );
  });

  it("requests a clean restart for a reclaimed interrupted worker", async () => {
    const claim = scheduledClaim();
    claim.run.workerSessionId = "interrupted-worker-session";
    services.claimRuns.mockResolvedValue([claim]);
    const send = vi
      .fn<ReturnType<ScheduleToFn>["send"]>()
      .mockResolvedValue(acceptedDelivery());
    const to = vi.fn<ScheduleToFn>(() => ({ send }));

    await runSchedule(to);

    expect(to).toHaveBeenCalledWith(expect.anything(), {
      restart: true,
      runId: claim.run.id,
    });
  });

  it("delivers recoverable Linq reports through the schedule channel handle", async () => {
    const report = scheduledReport();
    services.listReports.mockResolvedValue([
      { conversationChannel: "linq", runId: report.run.id },
    ]);
    services.claimReports.mockResolvedValue(report);
    const send = vi
      .fn<ReturnType<ScheduleToFn>["send"]>()
      .mockResolvedValue(acceptedDelivery("main-session"));
    const to = vi.fn<ScheduleToFn>(() => ({ send }));

    await runSchedule(to);

    expect(requests.report).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      auth: { authenticator: "scheduled-result" },
      turnPolicy: "queue",
    });
  });

  it("keeps Eve debug reports on its active-session callback", async () => {
    const report = scheduledReport();
    services.listReports.mockResolvedValue([
      { conversationChannel: "eve", runId: report.run.id },
    ]);
    const to = vi.fn<ScheduleToFn>();

    await runSchedule(to);

    expect(to).not.toHaveBeenCalled();
    expect(requests.report).toHaveBeenCalledExactlyOnceWith(report.run.id);
  });

  it("reports a worker that exhausts its dispatch attempts", async () => {
    const claim = scheduledClaim();
    services.claimRuns.mockResolvedValue([claim]);
    services.releaseRun.mockResolvedValue("dead_letter");
    services.claimReports.mockResolvedValue({
      ...scheduledReport(),
      job: claim.job,
      run: {
        ...scheduledReport().run,
        id: claim.run.id,
      },
    });
    const send = vi
      .fn<ReturnType<ScheduleToFn>["send"]>()
      .mockRejectedValue(new Error("Workflow did not accept the candidate."));
    const to = vi.fn<ScheduleToFn>(() => ({ send }));

    await runSchedule(to);

    expect(services.releaseRun).toHaveBeenCalledWith(
      claim.run.id,
      claim.run.leaseToken,
      "Workflow did not accept the candidate."
    );
    expect(requests.report).not.toHaveBeenCalled();
    expect(services.claimReports).toHaveBeenCalledExactlyOnceWith(claim.run.id);
  });
});

describe("scheduled report delivery", () => {
  const database = new PGlite();
  beforeAll(async () => {
    const fixture = drizzle(database, { schema });
    await migrate(fixture, { migrationsFolder: "./db/migrations" });
    // SAFETY: This test exercises the production invitation query with PGlite's compatible query builder.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The PGlite driver is a local substitute for the production PostgreSQL driver.
    vi.spyOn(Database, "db", "get").mockReturnValue(fixture as never);
    const token = await issueTelegramInvitation("second_tester");
    if (!(await redeemTelegramInvitation(token, "Second_Tester", "456"))) {
      throw new Error("Could not enroll the second Telegram test account.");
    }
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await database.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    services.releaseReport.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  it("holds an interrupted in-flight report without repeating an uncertain message", async () => {
    const report = scheduledReport();
    Object.assign(report.job, {
      conversationChannel: "telegram",
      conversationId: "456",
      createdByUserId: "telegram:456",
      workspaceId: accessScopeForUser("telegram:456").workspaceId,
    });
    Object.assign(report.run, {
      telegramReportPartsSent: 1,
      telegramReportPartInFlight: true,
    });
    services.claimReports.mockResolvedValue(report);
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    await dispatchScheduledReport({ to: vi.fn<ScheduleToFn>() }, report.run.id);
    expect(fetch).not.toHaveBeenCalled();
    expect(services.suppressUncertain).toHaveBeenCalledWith(
      report.run.id,
      report.run.reportLeaseToken,
      expect.stringMatching(/acknowledgement/u)
    );
    expect(services.finalizeReport).not.toHaveBeenCalled();
    expect(services.releaseReport).not.toHaveBeenCalled();
  });

  it("delivers the conclusion when a scheduled alert's chart viewer is unavailable", async () => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "456");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "fixture-token");
    vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "");
    const report = scheduledReport();
    const owner = accessScopeForUser("telegram:456");
    Object.assign(report.job, {
      conversationChannel: "telegram",
      conversationId: "456",
      createdByUserId: owner.userId,
      workspaceId: owner.workspaceId,
    });
    report.run.outcome = {
      ...resultOutcome,
      telegramLayout: "markdown-bubbles",
      artifacts: [{ id: "00000000-0000-4000-8000-000000000099" }],
    };
    services.claimReports.mockResolvedValue(report);
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ ok: true, result: { message_id: 12 } })
      );
    vi.stubGlobal("fetch", send);

    await dispatchScheduledReport({ to: vi.fn<ScheduleToFn>() }, report.run.id);

    expect(send).toHaveBeenCalledTimes(1);
    await expect(
      new Response(send.mock.calls[0]?.[1]?.body).json()
    ).resolves.toEqual({
      chat_id: "456",
      text: resultOutcome.summary,
      link_preview_options: { is_disabled: true },
    });
    expect(services.finalizeReport).toHaveBeenCalledWith(
      report.run.id,
      report.run.reportLeaseToken,
      "delivered",
      undefined
    );
  });

  it("dispatches a due worker using its redeemed private chat ID", async () => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123");
    const claim = scheduledClaim();
    Object.assign(claim.job, {
      conversationChannel: "telegram",
      conversationId: "456",
      createdByUserId: "telegram:456",
      workspaceId: accessScopeForUser("telegram:456").workspaceId,
    });
    services.claimRuns.mockResolvedValue([claim]);
    services.materialize.mockResolvedValue([]);
    services.listReports.mockResolvedValue([]);
    services.setSession.mockResolvedValue(true);
    const send = vi
      .fn<ReturnType<ScheduleToFn>["send"]>()
      .mockResolvedValue(acceptedDelivery());
    await runSchedule(vi.fn<ScheduleToFn>(() => ({ send })));
    expect(send.mock.calls[0]?.[1].auth).toMatchObject({
      principalId: "telegram:456",
      attributes: {
        conversationChannel: "telegram",
        conversationId: "456",
        workspaceId: claim.job.workspaceId,
      },
    });
  });

  it.each([
    ["123", "123", "123", 200, "delivered"],
    ["456", "456", "123", 200, "delivered"],
    ["123", "456", "123,456", 200, "suppressed"],
    ["123", "123", "456", 200, "suppressed"],
    ["123", "123", "123", 503, "retry"],
  ] as const)(
    "routes chat %s for owner %s invited %s after HTTP %s as %s",
    async (chatId, ownerId, invitations, status, expected) => {
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", invitations);
      vi.stubEnv("TELEGRAM_BOT_TOKEN", "fixture-token");
      const send = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json(
          {
            ok: status === 200,
            ...(status === 200 && { result: { message_id: 12 } }),
          },
          { status }
        )
      );
      vi.stubGlobal("fetch", send);
      const report = scheduledReport();
      Object.assign(report.job, {
        conversationChannel: "telegram",
        conversationId: chatId,
        createdByUserId: `telegram:${ownerId}`,
        workspaceId: accessScopeForUser(`telegram:${ownerId}`).workspaceId,
      });
      services.listReports.mockResolvedValue([
        { conversationChannel: "telegram", runId: report.run.id },
      ]);
      services.materialize.mockResolvedValue([]);
      services.claimRuns.mockResolvedValue([]);
      services.claimReports.mockResolvedValue(report);
      await runSchedule(vi.fn<ScheduleToFn>());
      const bodies = await Promise.all(
        send.mock.calls.map(([, request]) => new Response(request?.body).json())
      );
      expect(bodies).toEqual(
        expected === "suppressed"
          ? []
          : [
              {
                chat_id: chatId,
                text: resultOutcome.summary,
                link_preview_options: { is_disabled: true },
              },
            ]
      );
      expect(services.releaseReport.mock.calls).toEqual(
        expected === "retry"
          ? [
              [
                report.run.id,
                report.run.reportLeaseToken,
                "Telegram report delivery failed (HTTP 503).",
              ],
            ]
          : []
      );
      expect(
        services.finalizeReport.mock.calls.map((args) => args.slice(0, 3))
      ).toEqual(
        expected === "retry"
          ? []
          : [[report.run.id, report.run.reportLeaseToken, expected]]
      );
    }
  );

  it("routes Linq reports to the stored conversation", async () => {
    const report = scheduledReport();
    report.job.replyAnchorMessageId = "original-message";
    services.claimReports.mockResolvedValue(report);
    const send = vi
      .fn<ReturnType<ScheduleToFn>["send"]>()
      .mockResolvedValue(acceptedDelivery("main-session"));
    const to = vi.fn<ScheduleToFn>(() => ({ send }));
    const attachSession = vi.fn<(sessionId: string) => Session>();

    await dispatchScheduledReport({ attachSession, to }, report.run.id);

    expect(to).toHaveBeenCalledWith(expect.anything(), {
      adapterName: "linq",
      threadId: "linq:dm:chat-1",
    });
    expect(attachSession).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      auth: {
        attributes: {
          linqReplyAnchorMessageId: "original-message",
          scheduleId: report.job.id,
        },
        authenticator: "scheduled-result",
      },
      turnPolicy: "queue",
    });
    expect(send.mock.calls[0]?.[0]).toContain(
      `Reply handle: {"kind":"automation","id":"${report.job.id}"}`
    );
    expect(send.mock.calls[0]?.[0]).toContain(
      "Pass this exact value as send_message.replyTo for every user-visible message about this scheduled task."
    );
  });

  it("routes Eve reports to the stored debug session", async () => {
    const report = scheduledReport();
    report.job.conversationChannel = "eve";
    report.job.conversationId = "web-session";
    services.claimReports.mockResolvedValue(report);
    const send = vi.fn<Session["send"]>();
    const attached = attachedSession("web-session", send);
    send.mockResolvedValue(acceptedDelivery("web-session"));
    const attachSession = vi
      .fn<(sessionId: string) => Session>()
      .mockReturnValue(attached);
    const to = vi.fn<ScheduleToFn>();

    await dispatchScheduledReport({ attachSession, to }, report.run.id);

    expect(attachSession).toHaveBeenCalledExactlyOnceWith("web-session");
    expect(to).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[0]).toContain(
      "A background scheduled run has completed."
    );
    expect(send.mock.calls[0]?.[1].auth?.authenticator).toBe(
      "scheduled-result"
    );
    expect(send.mock.calls[0]?.[1].turnPolicy).toBe("queue");
  });

  it("suppresses reports for inactive Eve debug sessions", async () => {
    const report = scheduledReport();
    report.job.conversationChannel = "eve";
    report.job.conversationId = "retired-session";
    services.claimReports.mockResolvedValue(report);
    const send = vi
      .fn<Session["send"]>()
      .mockRejectedValue(new SessionNotActiveError());
    const attachSession = vi
      .fn<(sessionId: string) => Session>()
      .mockReturnValue(attachedSession("retired-session", send));

    await dispatchScheduledReport(
      { attachSession, to: vi.fn<ScheduleToFn>() },
      report.run.id
    );

    expect(services.finalizeReport).toHaveBeenCalledExactlyOnceWith(
      report.run.id,
      report.run.reportLeaseToken,
      "suppressed"
    );
  });
});

async function runSchedule(to: ScheduleToFn) {
  const tasks: Promise<unknown>[] = [];
  const args: ScheduleHandlerArgs = {
    appAuth: {
      attributes: {},
      authenticator: "test",
      principalId: "test-app",
      principalType: "app",
    },
    to,
    waitUntil(backgroundTask) {
      tasks.push(backgroundTask);
    },
  };
  dynamicSchedule.run(args);
  await Promise.all(tasks);
}

const resultOutcome = {
  kind: "result" as const,
  summary: "The price fell to $250.",
  urgency: "normal" as const,
};

function acceptedDelivery(sessionId = "worker-session"): Delivery {
  return {
    deliveryId: `${sessionId}-delivery`,
    result: vi.fn<Delivery["result"]>(),
    sessionId,
    stream: vi.fn<Delivery["stream"]>(),
  };
}

function attachedSession(id: string, send = vi.fn<Session["send"]>()): Session {
  return {
    cancel: vi.fn<Session["cancel"]>(),
    clear: vi.fn<Session["clear"]>(),
    compact: vi.fn<Session["compact"]>(),
    end: vi.fn<Session["end"]>(),
    id,
    prewarm: vi.fn<Session["prewarm"]>(),
    respond: vi.fn<Session["respond"]>(),
    send,
    stream: vi.fn<Session["stream"]>(),
  };
}

function scheduledClaim(): Awaited<
  ReturnType<typeof claimReadyScheduledAgentRuns>
>[number] {
  return {
    job: {
      createdAt: new Date("2026-09-01T12:00:00.000Z"),
      createdByUserId: "user-1",
      id: "00000000-0000-4000-8000-000000000001",
      lastError: null,
      lastRunAt: new Date("2026-09-02T13:00:00.000Z"),
      conversationChannel: "linq",
      conversationId: "linq:dm:chat-1",
      missedRunPolicy: "run_latest",
      nextRunAt: new Date("2026-09-03T13:00:00.000Z"),
      prompt: "Watch the price.",
      replyAnchorMessageId: null,
      telegramTopicId: null,
      telegramOriginSessionId: null,
      revision: 0,
      status: "active",
      timing: {
        frequency: "daily",
        kind: "calendar",
        localTime: "09:00",
        timezone: "America/New_York",
      },
      updatedAt: new Date("2026-09-01T12:00:00.000Z"),
      workspaceId: "workspace-1",
    },
    run: {
      attempts: 1,
      completedAt: null,
      createdAt: new Date("2026-09-02T13:00:00.000Z"),
      deferredCompletionTurnId: null,
      id: "00000000-0000-4000-8000-000000000002",
      pendingInputRequests: null,
      jobId: "00000000-0000-4000-8000-000000000001",
      lastError: null,
      leaseExpiresAt: new Date("2026-09-02T13:05:00.000Z"),
      leaseToken: "00000000-0000-4000-8000-000000000003",
      outcome: null,
      reportStatus: "not_ready",
      reportSequence: 0,
      telegramReportPartsSent: 0,
      telegramReportPartInFlight: false,
      reportLeaseExpiresAt: null,
      reportLeaseToken: null,
      retryAt: null,
      scheduledFor: new Date("2026-09-02T13:00:00.000Z"),
      startedAt: null,
      status: "running",
      updatedAt: new Date("2026-09-02T13:00:00.000Z"),
      workerSessionId: null,
    },
  };
}

function scheduledReport(): NonNullable<
  Awaited<ReturnType<typeof claimScheduledReport>>
> {
  const claim = scheduledClaim();
  return {
    job: claim.job,
    run: {
      ...claim.run,
      outcome: resultOutcome,
      reportSequence: 1,
      reportStatus: "queued",
      reportLeaseToken: "00000000-0000-4000-8000-000000000004",
      status: "completed",
    },
  };
}
