import { migrate } from "drizzle-orm/pglite/migrator";
import { PGlite } from "@electric-sql/pglite";
import type { Interaction } from "eve/events";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as schema from "../schema";

const databases: PGlite[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

describe("scheduled agent jobs", () => {
  it("cancels queued runs and prevents retry after cancellation while normal one-time runs still dispatch", async () => {
    const client = new PGlite();
    databases.push(client);
    const database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "db/migrations" });
    const Database = await import("@db");
    // SAFETY: The same Drizzle query builder runs against isolated PGlite.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the database driver changes.
    vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
    const { ensureScope } = await import("@db/services/scope");
    const jobs = await import("@db/services/scheduled-agent-jobs");
    const owner = { userId: "alice", workspaceId: "workspace:alice" };
    await ensureScope(owner);
    const conversation = {
      conversationChannel: "linq",
      conversationId: "linq:cancel-watch",
    } as const;
    const start = new Date("2026-09-01T12:00:00Z");
    const dueAt = new Date("2026-09-01T13:00:00Z");
    const create = (prompt: string) =>
      jobs.createScheduledAgentJob(
        owner,
        {
          ...conversation,
          missedRunPolicy: "run_latest",
          prompt,
          timing: { kind: "once", at: dueAt.toISOString() },
        },
        start
      );
    const kept = await create("Keep my scheduled reminder.");
    const queued = await create("Cancel my queued reminder.");
    const retry = await create("Cancel before retrying.");
    await jobs.materializeDueScheduledAgentRuns({ limit: 25, now: dueAt });
    await jobs.updateScheduledAgentJob(
      owner,
      conversation,
      queued.id,
      { status: "deleted" },
      dueAt
    );
    const claims = await jobs.claimReadyScheduledAgentRuns({
      leaseForMs: 30_000,
      limit: 25,
      now: dueAt,
    });
    expect(claims.map(({ job }) => job.id)).toEqual(
      expect.arrayContaining([kept.id, retry.id])
    );
    expect(claims).toHaveLength(2);
    const claimed = claims.find(({ job }) => job.id === retry.id);
    if (!claimed?.run.leaseToken)
      throw new Error("Expected the scheduled run lease.");
    await jobs.updateScheduledAgentJob(
      owner,
      conversation,
      retry.id,
      { status: "deleted" },
      dueAt
    );
    await expect(
      jobs.releaseScheduledAgentRun(
        claimed.run.id,
        claimed.run.leaseToken,
        "Dispatch failed.",
        dueAt
      )
    ).resolves.toBe("completed");
    const runs = await database.select().from(schema.scheduledAgentRuns);
    for (const id of [queued.id, retry.id]) {
      expect(runs.find(({ jobId }) => jobId === id)).toMatchObject({
        status: "completed",
        reportStatus: "not_needed",
        retryAt: null,
      });
    }
  }, 15_000);

  it("materializes one occurrence, leases its worker, and persists reporting", async () => {
    const client = new PGlite();
    databases.push(client);
    const pgliteDatabase = drizzle(client, { schema });
    await migrate(pgliteDatabase, { migrationsFolder: "db/migrations" });
    const Database = await import("@db");
    // SAFETY: PGlite implements the query-builder surface exercised by this service while retaining the shared Drizzle schema.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The focused test swaps only the database driver.
    vi.spyOn(Database, "db", "get").mockReturnValue(pgliteDatabase as never);
    const scope = await import("@db/services/scope");
    const jobs = await import("@db/services/scheduled-agent-jobs");
    const leases = await import("@db/services/scheduled-agent-run-leases");
    const alice = { userId: "alice", workspaceId: "workspace:alice" };
    const bob = { userId: "bob", workspaceId: "workspace:bob" };
    const aliceConversation = {
      conversationChannel: "linq" as const,
      conversationId: "linq:chat-alice",
    };
    const bobConversation = {
      conversationChannel: "linq" as const,
      conversationId: "linq:chat-bob",
    };
    await scope.ensureScope(alice);
    await scope.ensureScope(bob);

    const now = new Date("2026-09-01T12:00:00.000Z");
    // Create future jobs so this test's earlier materialization and lease
    // assertions still exercise only their intended due occurrences.
    const telegramAlice = {
      userId: "telegram:123",
      workspaceId: "personal:alice",
    };
    const telegramBob = { userId: "telegram:456", workspaceId: "personal:bob" };
    const telegramJob = {
      conversationChannel: "telegram" as const,
      conversationId: "123",
      missedRunPolicy: "run_latest" as const,
      prompt: "Review Alice's watchlist.",
      timing: { kind: "once" as const, at: "2027-03-13T04:00:00.000Z" },
    };
    await scope.ensureScope(telegramAlice);
    await scope.ensureScope(telegramBob);
    const firstJob = await jobs.createScheduledAgentJob(
      telegramAlice,
      telegramJob,
      now
    );
    await jobs.createScheduledAgentJob(
      telegramBob,
      { ...telegramJob, conversationId: "456" },
      now
    );
    await expect(
      jobs.createScheduledAgentJob(telegramBob, telegramJob, now)
    ).rejects.toThrow(/Failed query/u);
    expect(await jobs.listScheduledAgentJobs(telegramBob, telegramJob)).toEqual(
      []
    );
    expect(
      await jobs.updateScheduledAgentJob(
        telegramBob,
        telegramJob,
        firstJob.id,
        { status: "paused" },
        now
      )
    ).toBeUndefined();
    const topicSchedule = {
      ...telegramJob,
      telegramTopicId: 123,
      telegramOriginSessionId: "session-a",
      replyAnchorMessageId: "700",
    };
    const topicJob = await jobs.createScheduledAgentJob(
      telegramAlice,
      topicSchedule,
      now
    );
    expect(
      await jobs.listScheduledAgentJobs(telegramAlice, topicSchedule)
    ).toMatchObject([{ id: topicJob.id, telegramTopicId: 123 }]);
    expect(
      await jobs.listScheduledAgentJobs(telegramAlice, {
        ...topicSchedule,
        telegramOriginSessionId: "different-session",
      })
    ).toMatchObject([{ id: topicJob.id }]);
    expect(
      await jobs.listScheduledAgentJobs(telegramAlice, {
        ...topicSchedule,
        telegramTopicId: 987,
      })
    ).toEqual([]);
    expect(
      await jobs.listScheduledAgentJobs(telegramAlice, {
        ...telegramJob,
        telegramOriginSessionId: "root",
      })
    ).toMatchObject([{ id: firstJob.id }]);
    const created = await jobs.createScheduledAgentJob(
      alice,
      {
        ...aliceConversation,
        missedRunPolicy: "run_latest",
        prompt: "Check for a material price change.",
        timing: {
          anchoredAt: "2026-09-01T13:00:00.000Z",
          everyMinutes: 60,
          kind: "interval",
        },
      },
      now
    );
    expect(await jobs.listScheduledAgentJobs(bob, aliceConversation)).toEqual(
      []
    );
    expect(await jobs.listScheduledAgentJobs(alice, bobConversation)).toEqual(
      []
    );
    expect(await jobs.listScheduledAgentJobs(alice, aliceConversation)).toEqual(
      [{ ...created, latestRun: null }]
    );
    await jobs.updateScheduledAgentJob(
      alice,
      aliceConversation,
      created.id,
      { prompt: "Check for a meaningful price change." },
      new Date("2026-09-01T12:30:00.000Z")
    );
    expect(await jobs.listScheduledAgentJobs(alice, aliceConversation)).toEqual(
      [
        expect.objectContaining({
          nextRunAt: new Date("2026-09-01T13:00:00.000Z"),
          prompt: "Check for a meaningful price change.",
        }),
      ]
    );

    const dueAt = new Date("2026-09-01T13:00:00.000Z");
    await jobs.materializeDueScheduledAgentRuns({ limit: 25, now: dueAt });
    expect(
      await jobs.materializeDueScheduledAgentRuns({ limit: 25, now: dueAt })
    ).toEqual([]);
    let [claim] = await jobs.claimReadyScheduledAgentRuns({
      leaseForMs: 21_600_000,
      limit: 25,
      now: dueAt,
    });
    if (!claim?.run.leaseToken) throw new Error("Expected one leased run.");
    expect(claim).toMatchObject({
      job: { id: created.id, ...aliceConversation },
      run: { attempts: 1, scheduledFor: dueAt, startedAt: null },
    });
    expect(
      await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 21_600_000,
        limit: 25,
        now: dueAt,
      })
    ).toEqual([]);

    expect(
      await jobs.setScheduledRunSession(
        claim.run.id,
        claim.run.leaseToken,
        "worker-session"
      )
    ).toBe(true);
    const workerStartedAt = new Date("2026-09-01T13:00:05.000Z");
    expect(
      await jobs.markScheduledAgentRunStarted(
        claim.run.id,
        claim.run.leaseToken,
        "worker-session",
        21_600_000,
        workerStartedAt
      )
    ).toBe(true);
    expect(
      await leases.isScheduledAgentRunLeaseActive(
        claim.run.id,
        claim.run.leaseToken,
        new Date("2026-09-01T13:00:06.000Z")
      )
    ).toBe(true);
    expect(
      await jobs.markScheduledAgentRunStarted(
        claim.run.id,
        claim.run.leaseToken,
        "worker-session",
        21_600_000,
        new Date("2026-09-01T13:00:10.000Z")
      )
    ).toBe(true);
    expect(
      await jobs.markScheduledAgentRunStarted(
        claim.run.id,
        "00000000-0000-4000-8000-000000000099",
        "stale-worker-session",
        21_600_000,
        workerStartedAt
      )
    ).toBe(false);
    const [listedJob] = await jobs.listScheduledAgentJobs(
      alice,
      aliceConversation
    );
    expect(listedJob?.latestRun).toMatchObject({
      id: claim.run.id,
      startedAt: workerStartedAt,
      status: "running",
      workerSessionId: "worker-session",
    });
    const question = {
      call: {
        callId: "call-question",
        input: { prompt: "Which airport should I use?" },
        name: "ask_question",
      },
      interactionId: "interaction-question",
      request: {
        allowFreeform: true,
        kind: "question",
        prompt: "Which airport should I use?",
      },
      status: "open",
      stepIndex: 0,
      turnId: "turn-1",
    } satisfies Interaction;
    const waiting = await jobs.waitForScheduledAgentRunInput(
      claim.run.id,
      claim.run.leaseToken,
      [question],
      new Date("2026-09-01T13:01:00.000Z")
    );
    expect(waiting).toMatchObject({
      pendingInputRequests: [question],
      reportSequence: 1,
      reportStatus: "pending",
      status: "waiting_for_input",
    });
    expect(
      await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 21_600_000,
        limit: 25,
        now: new Date("2026-09-02T13:00:00.000Z"),
      })
    ).toEqual([]);
    const questionReport = await jobs.claimScheduledReport(
      claim.run.id,
      new Date("2026-09-01T13:01:30.000Z")
    );
    if (!questionReport?.run.reportLeaseToken) {
      throw new Error("Expected the pending question to be reportable.");
    }
    expect(
      await jobs.getScheduledAgentRunInputForReport(
        claim.run.id,
        questionReport.run.reportLeaseToken
      )
    ).toMatchObject({ leaseToken: claim.run.leaseToken });
    expect(
      await jobs.getScheduledAgentRunInputForReport(
        claim.run.id,
        "00000000-0000-4000-8000-000000000099"
      )
    ).toBeUndefined();
    await jobs.finalizeScheduledReport(
      claim.run.id,
      questionReport.run.reportLeaseToken,
      "suppressed"
    );
    expect(
      await jobs.listRecoverableScheduledReports(
        new Date("2026-09-01T13:06:00.000Z")
      )
    ).toEqual([]);
    expect(
      await jobs.listRecoverableScheduledReports(
        new Date("2026-09-01T13:07:00.000Z")
      )
    ).toEqual([{ conversationChannel: "linq", runId: claim.run.id }]);
    const retriedQuestionReport = await jobs.claimScheduledReport(
      claim.run.id,
      new Date("2026-09-01T13:07:00.000Z")
    );
    if (!retriedQuestionReport?.run.reportLeaseToken) {
      throw new Error(
        "Expected the unanswered question to be reportable again."
      );
    }
    await jobs.finalizeScheduledReport(
      claim.run.id,
      retriedQuestionReport.run.reportLeaseToken,
      "delivered"
    );
    expect(
      await jobs.getScheduledAgentRunInput(bob, aliceConversation, claim.run.id)
    ).toBeUndefined();
    expect(
      await jobs.getScheduledAgentRunInput(alice, bobConversation, claim.run.id)
    ).toBeUndefined();
    expect(
      await jobs.getScheduledAgentRunInput(
        alice,
        aliceConversation,
        claim.run.id
      )
    ).toMatchObject({
      leaseToken: claim.run.leaseToken,
    });
    const resumed = await jobs.claimScheduledAgentRunInput(
      claim.run.id,
      claim.run.leaseToken,
      new Date("2026-09-01T13:02:00.000Z")
    );
    expect(resumed).toMatchObject({
      run: { pendingInputRequests: [question], status: "running" },
    });
    await jobs.finishScheduledAgentRunInput(
      claim.run.id,
      claim.run.leaseToken,
      new Date("2026-09-01T13:02:01.000Z")
    );
    expect(
      await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 21_600_000,
        limit: 25,
        now: new Date("2026-09-01T19:03:00.000Z"),
      })
    ).toEqual([]);
    expect(
      await jobs.releaseScheduledAgentRun(
        claim.run.id,
        claim.run.leaseToken,
        "Worker failed after resumption.",
        new Date("2026-09-01T19:03:00.000Z")
      )
    ).toBe("queued");
    expect(
      await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 21_600_000,
        limit: 25,
        now: new Date("2026-09-01T19:07:00.000Z"),
      })
    ).toEqual([]);
    const [recoveredWorker] = await jobs.claimReadyScheduledAgentRuns({
      leaseForMs: 21_600_000,
      limit: 25,
      now: new Date("2026-09-01T19:08:00.000Z"),
    });
    if (!recoveredWorker?.run.leaseToken) {
      throw new Error("Expected the interrupted worker to be reclaimed.");
    }
    expect(recoveredWorker.run).toMatchObject({
      attempts: 2,
      startedAt: null,
      workerSessionId: "worker-session",
    });
    claim = recoveredWorker;
    await jobs.setScheduledRunSession(
      claim.run.id,
      claim.run.leaseToken,
      "replacement-worker-session"
    );
    const completed = await jobs.completeScheduledAgentRun(
      claim.run.id,
      claim.run.leaseToken,
      { kind: "result", summary: "The price fell to $250.", urgency: "normal" },
      new Date("2026-09-01T19:08:03.000Z")
    );
    expect(completed).toMatchObject({
      run: {
        deferredCompletionTurnId: null,
        reportSequence: 2,
        reportStatus: "pending",
        status: "completed",
        workerSessionId: "replacement-worker-session",
      },
    });
    const report = await jobs.claimScheduledReport(claim.run.id, dueAt);
    expect(report).toMatchObject({
      job: { id: created.id },
      run: { reportStatus: "queued" },
    });
    const recovered = await Promise.all([
      jobs.listRecoverableScheduledReports(
        new Date("2026-09-01T13:10:00.000Z")
      ),
      jobs.listRecoverableScheduledReports(
        new Date("2026-09-01T13:10:00.000Z")
      ),
    ]);
    expect(recovered.flat().map(({ runId }) => runId)).toContain(claim.run.id);
    const competingClaims = await Promise.all([
      jobs.claimScheduledReport(claim.run.id, dueAt),
      jobs.claimScheduledReport(claim.run.id, dueAt),
    ]);
    expect(competingClaims.filter(Boolean)).toHaveLength(1);
    const currentReportLease = competingClaims.find(
      (candidate) => candidate !== undefined
    )?.run.reportLeaseToken;
    if (!currentReportLease) throw new Error("Expected one report lease.");
    await jobs.finalizeScheduledReport(
      claim.run.id,
      "00000000-0000-4000-8000-000000000099",
      "delivered"
    );
    expect(
      await jobs.listRecoverableScheduledReports(
        new Date("2026-09-01T13:04:00.000Z")
      )
    ).toEqual([]);
    await jobs.beginTelegramReportPart(claim.run.id, currentReportLease, 0);
    await expect(
      jobs.beginTelegramReportPart(claim.run.id, currentReportLease, 0)
    ).rejects.toThrow(/lease/u);
    await jobs.confirmTelegramReportPart(claim.run.id, currentReportLease, 1);
    await jobs.beginTelegramReportPart(claim.run.id, currentReportLease, 1);
    await jobs.releaseScheduledReport(
      claim.run.id,
      currentReportLease,
      "Telegram rejected the second part."
    );
    const resumedReport = await jobs.claimScheduledReport(claim.run.id);
    expect(resumedReport?.run).toMatchObject({
      telegramReportPartsSent: 1,
      telegramReportPartInFlight: false,
    });
    const resumeLease = resumedReport?.run.reportLeaseToken;
    if (!resumeLease) throw new Error("Missing report retry lease.");
    await jobs.beginTelegramReportPart(claim.run.id, resumeLease, 1);
    await jobs.confirmTelegramReportPart(claim.run.id, resumeLease, 2);
    await jobs.finalizeScheduledReport(claim.run.id, resumeLease, "delivered");
    expect(await jobs.listRecoverableScheduledReports(dueAt)).toEqual([]);

    expect(
      await jobs.updateScheduledAgentJob(bob, aliceConversation, created.id, {
        status: "paused",
      })
    ).toBeUndefined();
    expect(
      await jobs.updateScheduledAgentJob(alice, bobConversation, created.id, {
        status: "paused",
      })
    ).toBeUndefined();
    expect(await jobs.listScheduledAgentJobs(alice, aliceConversation)).toEqual(
      [
        expect.objectContaining({
          nextRunAt: new Date("2026-09-01T14:00:00.000Z"),
          status: "active",
        }),
      ]
    );
    await jobs.updateScheduledAgentJob(alice, aliceConversation, created.id, {
      status: "paused",
    });
    await jobs.createScheduledAgentJob(
      bob,
      {
        ...bobConversation,
        missedRunPolicy: "run_latest",
        prompt: "Check the hourly value.",
        timing: {
          anchoredAt: "2026-09-01T13:00:00.000Z",
          everyMinutes: 60,
          kind: "interval",
        },
      },
      now
    );

    const recoveredAt = new Date("2026-09-08T13:30:00.000Z");
    await jobs.materializeDueScheduledAgentRuns({
      limit: 25,
      now: recoveredAt,
    });
    let [latestClaim] = await jobs.claimReadyScheduledAgentRuns({
      leaseForMs: 21_600_000,
      limit: 25,
      now: recoveredAt,
    });

    expect(latestClaim).toMatchObject({
      job: { nextRunAt: new Date("2026-09-08T14:00:00.000Z") },
      run: { scheduledFor: new Date("2026-09-08T13:00:00.000Z") },
    });
    let retryAt = recoveredAt;
    /* oxlint-disable eslint/no-await-in-loop -- Each new lease follows release of the previous attempt. */
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (!latestClaim?.run.leaseToken) {
        throw new Error("Expected a leased run.");
      }
      await jobs.releaseScheduledAgentRun(
        latestClaim.run.id,
        latestClaim.run.leaseToken,
        "Source unavailable.",
        retryAt
      );
      retryAt = new Date(retryAt.getTime() + 5 * 60_000);
      [latestClaim] = await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 21_600_000,
        limit: 25,
        now: retryAt,
      });
    }

    /* oxlint-enable eslint/no-await-in-loop */
    expect(await jobs.listScheduledAgentJobs(bob, bobConversation)).toEqual([
      expect.objectContaining({ lastError: "Source unavailable." }),
    ]);
    expect(
      await jobs.listScheduledAgentJobs(bob, {
        conversationChannel: "linq",
        conversationId: "linq:another-chat",
      })
    ).toEqual([]);

    const [acceptedRun] = await pgliteDatabase
      .insert(schema.scheduledAgentRuns)
      .values({
        attempts: 1,
        jobId: created.id,
        leaseExpiresAt: new Date("2026-09-09T13:05:00.000Z"),
        leaseToken: "00000000-0000-4000-8000-000000000010",
        scheduledFor: new Date("2026-09-09T13:00:00.000Z"),
        startedAt: null,
        status: "running",
        workerSessionId: "accepted-worker-session",
      })
      .returning();
    if (!acceptedRun) throw new Error("Expected an accepted worker run.");
    expect(
      await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 300_000,
        limit: 25,
        now: new Date("2026-09-09T13:06:00.000Z"),
      })
    ).toEqual([]);

    const [exhaustedRun] = await pgliteDatabase
      .insert(schema.scheduledAgentRuns)
      .values({
        attempts: 3,
        jobId: created.id,
        leaseExpiresAt: new Date("2026-09-09T14:05:00.000Z"),
        leaseToken: "00000000-0000-4000-8000-000000000011",
        scheduledFor: new Date("2026-09-09T14:00:00.000Z"),
        status: "running",
      })
      .returning();
    if (!exhaustedRun) throw new Error("Expected an exhausted worker run.");
    expect(
      await jobs.claimReadyScheduledAgentRuns({
        leaseForMs: 300_000,
        limit: 25,
        now: new Date("2026-09-09T14:06:00.000Z"),
      })
    ).toEqual([]);
    expect(
      await jobs.claimScheduledReport(
        exhaustedRun.id,
        new Date("2026-09-09T14:06:01.000Z")
      )
    ).toMatchObject({
      run: {
        outcome: {
          kind: "blocked",
          summary:
            "The scheduled task could not complete after three attempts.",
        },
        reportStatus: "queued",
        status: "dead_letter",
      },
    });
  }, 20_000);
});
