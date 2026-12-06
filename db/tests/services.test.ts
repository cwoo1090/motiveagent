import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Database from "@db";
import { env } from "@shared/environment";
import * as schema from "../schema";
import {
  browserTraceDomains as browserTraceDomainsTable,
  browserTraces as browserTracesTable,
} from "../schema";

const databases: PGlite[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

describe("database services", () => {
  it("preserves workspace ownership across application domains", async () => {
    const client = new PGlite();
    databases.push(client);
    const pgliteDatabase = drizzle(client, { schema });
    await migrate(pgliteDatabase, { migrationsFolder: "db/migrations" });
    // SAFETY: PGlite implements the query-builder surface exercised by these services despite using a different Drizzle driver.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This test swaps only the driver while retaining the shared Drizzle schema and query-builder contract.
    const database = pgliteDatabase as never;
    vi.spyOn(Database, "db", "get").mockReturnValue(database);

    const [
      browserImages,
      browsers,
      browserTraces,
      chats,
      chatTasks,
      secrets,
      sessions,
      settings,
      scope,
      vault,
    ] = await Promise.all([
      import("@db/services/browser-images"),
      import("@db/services/browsers"),
      import("@db/services/browser-traces"),
      import("@db/services/chats"),
      import("@db/services/chat-tasks"),
      import("@db/services/secrets"),
      import("@db/services/sessions"),
      import("@db/services/settings"),
      import("@db/services/scope"),
      import("@db/services/vault"),
    ]);
    const alice = { userId: "alice", workspaceId: "workspace:alice" };
    const bob = { userId: "bob", workspaceId: "workspace:bob" };

    const chatOwner = { userId: "user-42", workspaceId: "activity-owner" };
    const sessionId = "activity-session";
    await scope.ensureScope(chatOwner);
    expect(
      await chats.recordOwnedChatActivity(chatOwner, sessionId, "channel:eve")
    ).toBe(false);
    await sessions.claimSession(chatOwner, sessionId);
    expect(
      await chats.recordOwnedChatActivity(chatOwner, sessionId, "channel:eve")
    ).toBe(true);
    expect(await chats.readChat(chatOwner, sessionId)).toMatchObject({
      title: "New chat",
      channel: "channel:eve",
    });
    await chats.saveChat(chatOwner, {
      sessionId,
      title: "Original title",
      usage: { inputTokens: 10, outputTokens: 2, costUsd: null },
    });
    expect(
      await chats.recordOwnedChatActivity(
        { ...chatOwner, userId: "foreign" },
        sessionId,
        "channel:telegram"
      )
    ).toBe(false);
    expect(
      await chats.recordOwnedChatActivity(bob, sessionId, "channel:telegram")
    ).toBe(false);
    expect(
      await chats.recordOwnedChatActivity(chatOwner, sessionId, "channel:eve")
    ).toBe(true);
    expect(await chats.readChat(chatOwner, sessionId)).toMatchObject({
      title: "Original title",
      channel: "channel:eve",
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect(
      await chats.recordOwnedChatActivity(
        chatOwner,
        sessionId,
        chatTasks.chatTaskChannel
      )
    ).toBe(true);
    expect(
      await chats.recordOwnedChatActivity(chatOwner, sessionId, "channel:eve")
    ).toBe(false);
    expect(await chats.listChats(chatOwner)).toEqual([]);

    // New users can choose their model before creating their first chat.
    await settings.selectGatewayModel(alice, "openai/test");
    await scope.ensureScope(bob);

    const { saveWorkspacePriceChart, readWorkspacePriceChart } =
      await import("@db/services/price-charts");
    const { candleSource } = await import("@shared/telegram-chart/contract");
    const { computeChartStudies } =
      await import("@shared/telegram-chart/studies");
    const at = "2026-11-23T15:30:00+09:00";
    const candles = [
      {
        at: "2026-11-20T15:30:00+09:00",
        open: 179000,
        high: 179600,
        low: 178000,
        close: 179400,
        volume: 20000000,
      },
      {
        at,
        open: 174000,
        high: 181100,
        low: 171500,
        close: 180600,
        volume: 32854204,
      },
    ];
    const { studies } = computeChartStudies(candles, at, [
      { type: "sma", period: 2 },
    ]);
    const chartId = await saveWorkspacePriceChart(alice, {
      symbol: "005930",
      name: "삼성전자",
      interval: "1d",
      unit: "KRW",
      timeZone: "Asia/Seoul",
      period: { kind: "latest", count: 1 },
      from: null,
      through: null,
      complete: true,
      visibleFrom: at,
      movingAverages: [],
      referencePrice: 175000,
      source: candleSource,
      candles,
      studies,
    });
    await expect(
      readWorkspacePriceChart(alice, chartId)
    ).resolves.toMatchObject({
      symbol: "005930",
      referencePrice: 175000,
      showVolume: false,
      studies: [
        {
          type: "sma",
          parameters: { period: 2 },
          series: [{ points: [[0, 180000]] }],
        },
      ],
    });
    // Initial v1 JSON predates both the volume toggle and technical studies.
    await client.query(
      "UPDATE price_charts SET snapshot = snapshot - 'showVolume' - 'studies' WHERE id = $1",
      [chartId]
    );
    await expect(
      readWorkspacePriceChart(alice, chartId)
    ).resolves.toMatchObject({
      movingAverages: [],
      showVolume: true,
      studies: [],
    });
    await expect(readWorkspacePriceChart(bob, chartId)).resolves.toBeNull();
    await expect(
      readWorkspacePriceChart({ ...alice, userId: bob.userId }, chartId)
    ).resolves.toBeNull();
    await expect(
      readWorkspacePriceChart(
        { ...alice, workspaceId: bob.workspaceId },
        chartId
      )
    ).resolves.toBeNull();

    const imageInput = {
      browserSessionId: "browser-alice",
      idempotencyKey: "worker-session:call-image",
      label: "Product image",
      rootSessionId: "session-alice",
      sourceKind: "viewport",
      workerSessionId: "worker-alice",
    };
    const firstReservation = await browserImages.reserveBrowserImageArtifact(
      alice,
      imageInput
    );
    const retryReservation = await browserImages.reserveBrowserImageArtifact(
      alice,
      imageInput
    );
    expect(firstReservation.status).toBe("pending");
    expect(retryReservation).toEqual(firstReservation);
    if (firstReservation.status !== "pending") {
      throw new Error("Expected a pending browser image reservation.");
    }
    const finalized = await browserImages.finalizeBrowserImageArtifact(
      alice,
      firstReservation.reservation,
      {
        byteSize: 8,
        contentHash: "content-hash",
        filename: "product.png",
        mediaType: "image/png",
        sourceKind: "viewport",
        storagePathname: `/tmp/openinstinct-artifact-${firstReservation.reservation.id}-content-hash`,
      }
    );
    const image = finalized.image;
    expect(image).toMatchObject({
      byteSize: 8,
      label: "Product image",
      mediaType: "image/png",
    });
    await expect(
      browserImages.finalizeBrowserImageArtifact(
        alice,
        firstReservation.reservation,
        {
          byteSize: 9,
          contentHash: "losing-content-hash",
          filename: "losing.png",
          mediaType: "image/png",
          sourceKind: "viewport",
          storagePathname: `/tmp/openinstinct-artifact-${firstReservation.reservation.id}-losing-content-hash`,
        }
      )
    ).resolves.toEqual(finalized);
    const storedImage = await browserImages.readReadyBrowserImageArtifact(
      alice,
      image.id,
      { rootSessionId: "session-alice" }
    );
    expect(storedImage?.createdAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
    );
    expect(
      await browserImages.readReadyBrowserImageArtifact(bob, image.id)
    ).toBeUndefined();
    expect(
      await browserImages.reserveBrowserImageArtifact(alice, imageInput)
    ).toEqual({ image, status: "ready" });
    await expect(
      browserImages.reserveBrowserImageArtifact(alice, {
        ...imageInput,
        workerSessionId: "different-worker",
      })
    ).rejects.toThrow("idempotency key is already in use");

    await sessions.claimSession(alice, "session-alice");
    const taskInput = {
      chatSessionId: "session-alice",
      originMessageId: "original:user",
      originText: "Investigate the market",
      revision: 1,
      title: "Market investigation",
    };
    const task = await chatTasks.createChatTask(alice, taskInput);
    expect(await chatTasks.createChatTask(alice, taskInput)).toEqual(task);
    expect(await chatTasks.listChatTasks(bob, "session-alice")).toEqual([]);
    expect(await chatTasks.cancelChatTask(bob, task.id)).toBeUndefined();
    expect(
      await chatTasks.reviseChatTask(bob, "session-alice", task.id, 2)
    ).toBeUndefined();
    expect(
      await chatTasks.reviseChatTask(alice, "session-alice", task.id, 2)
    ).toMatchObject({ id: task.id, revision: 2 });
    await chatTasks.finishChatTask(task.id, 1, "completed", "Outdated result");
    expect(await chatTasks.listChatTasks(alice, "session-alice")).toMatchObject(
      [{ status: "running", result: null }]
    );
    await chatTasks.finishChatTask(
      task.id,
      2,
      "completed",
      "Updated result",
      "Check margins next?"
    );
    expect(await chatTasks.listChatTasks(alice, "session-alice")).toMatchObject(
      [
        {
          id: task.id,
          originMessageId: taskInput.originMessageId,
          status: "completed",
          result: "Updated result",
          followUp: "Check margins next?",
        },
      ]
    );
    const recentTasks = await chatTasks.recentChatTaskContext(
      alice,
      "session-alice"
    );
    expect(recentTasks).toMatchObject([
      {
        taskId: task.id,
        result: "Updated result",
        followUp: "Check margins next?",
      },
    ]);
    expect(recentTasks[0]?.finishedAt).toBeInstanceOf(Date);
    expect(await chatTasks.recentChatTaskContext(bob, "session-alice")).toEqual(
      []
    );

    expect(await sessions.isSessionOwned(alice, "session-alice")).toBe(true);
    expect(await sessions.isSessionOwned(bob, "session-alice")).toBe(false);

    await sessions.claimSession(alice, "session-imessage");
    expect(await chats.listChats(alice)).toEqual([]);

    await sessions.claimSession(bob, "session-alice");
    expect(await sessions.isSessionOwned(alice, "session-alice")).toBe(true);
    expect(await sessions.isSessionOwned(bob, "session-alice")).toBe(false);

    await Promise.all([
      chats.saveChat(alice, {
        channel: "http",
        sessionId: "session-alice",
        usage: { costUsd: 0.25, inputTokens: 10, outputTokens: 4 },
      }),
      chats.saveChat(alice, {
        sessionId: "session-alice",
        title: "Initial title",
      }),
    ]);
    expect(await chats.readChat(alice, "session-alice")).toMatchObject({
      channel: "http",
      title: "Initial title",
    });
    await chats.saveChat(alice, {
      sessionId: "session-alice",
      title: "Updated title",
    });
    await chats.saveChat(alice, {
      channel: "channel:linq",
      sessionId: "session-imessage",
    });

    const aliceChat = await chats.readChat(alice, "session-alice");
    expect(aliceChat?.title).toBe("Updated title");
    expect(aliceChat?.channel).toBe("http");
    expect(aliceChat?.usage).toEqual({
      costUsd: 0.25,
      inputTokens: 10,
      outputTokens: 4,
    });
    expect(await chats.readChat(bob, "session-alice")).toBeUndefined();
    const indexedChats = await chats.listChats(alice);
    expect(indexedChats).toHaveLength(2);
    expect(
      indexedChats.find((chat) => chat.sessionId === "session-alice")
    ).toEqual({
      ...aliceChat,
      usage: { inputTokens: 10, outputTokens: 4, costUsd: null },
    });
    await sessions.claimSession(alice, "private-task-session");
    await chatTasks.setChatTaskSession(task.id, "private-task-session");
    const workerChat = {
      channel: chatTasks.chatTaskChannel,
      sessionId: "private-task-session",
      usage: { inputTokens: 31, outputTokens: 4, costUsd: 0.125 },
    };
    await chats.recordSessionUsage(
      alice,
      workerChat.sessionId,
      workerChat.channel,
      workerChat.usage
    );
    await chats.saveChat(alice, {
      ...workerChat,
      usage: { inputTokens: 9, outputTokens: 2, costUsd: 0.01 },
    });
    await chats.recordSessionUsage(
      alice,
      workerChat.sessionId,
      workerChat.channel,
      workerChat.usage
    );
    await chats.saveChat(alice, {
      sessionId: workerChat.sessionId,
      title: "Client write to a private worker",
      usage: { inputTokens: 99, outputTokens: 99, costUsd: 5 },
    });
    expect(await chats.readChat(alice, workerChat.sessionId)).toBeUndefined();
    const withWorker = await chats.listChats(alice);
    expect(withWorker.map((chat) => chat.sessionId)).not.toContain(
      workerChat.sessionId
    );
    expect(
      withWorker.find((chat) => chat.sessionId === taskInput.chatSessionId)
        ?.usage
    ).toEqual({
      inputTokens: 41,
      outputTokens: 8,
      costUsd: 0.375,
    });
    expect(
      await chatTasks.listChatTasks(alice, taskInput.chatSessionId)
    ).toMatchObject([{ workerUsage: workerChat.usage }]);
    expect(
      indexedChats.find((chat) => chat.sessionId === "session-imessage")
    ).toMatchObject({ channel: "channel:linq", title: "New chat" });
    expect(await chats.listChats(bob)).toEqual([]);

    await chats.saveChat(bob, {
      sessionId: "session-alice",
      title: "Bob's title",
    });
    await chats.saveChat(bob, { sessionId: "session-unknown", title: "Probe" });
    expect(await chats.readChat(alice, "session-alice")).toEqual(aliceChat);
    expect(await chats.readChat(bob, "session-alice")).toBeUndefined();
    expect(await chats.readChat(bob, "session-unknown")).toBeUndefined();
    expect(await chats.listChats(bob)).toEqual([]);

    await browsers.createBrowserSession(alice, {
      createdAt: new Date().toISOString(),
      sessionId: "browser-alice",
      workerSessionId: "worker-alice",
    });
    expect(await browsers.listHandoffBrowsers(alice, ["worker-alice"])).toEqual(
      [{ sessionId: "browser-alice" }]
    );
    expect(await browsers.listHandoffBrowsers(alice, ["other-worker"])).toEqual(
      []
    );
    expect(await browsers.listHandoffBrowsers(bob, ["worker-alice"])).toEqual(
      []
    );
    expect(
      await browsers.readBrowserSession(alice, "browser-alice")
    ).toMatchObject({ workerSessionId: "worker-alice" });
    expect(
      await browsers.readBrowserSession(bob, "browser-alice")
    ).toBeUndefined();
    expect(await browsers.listBrowserSessions(alice)).toHaveLength(1);
    expect(
      await browsers.listWorkerBrowserSessions(alice, "worker-alice")
    ).toHaveLength(1);
    expect(
      await browsers.listWorkerBrowserSessions(bob, "worker-alice")
    ).toEqual([]);
    expect(await browsers.deleteBrowserSession(bob, "browser-alice")).toBe(
      false
    );

    const { serializeLoginVaultPayload } = await import("@shared/vault/schema");
    await browserTraces.beginBrowserTrace(alice, {
      sessionId: "worker-alice",
      startedAt: "2026-08-31T00:00:00.000Z",
      task: "Order the blue mug",
    });
    await browserTraces.recordBrowserTraceDomains(alice, "worker-alice", [
      "shop.example.com",
      "shop.example.com",
    ]);
    await browserTraces.recordBrowserTraceDomains(bob, "worker-alice", [
      "intruder.example.com",
    ]);
    await browserTraces.completeBrowserTrace(alice, "worker-alice", {
      completedAt: "2026-08-31T00:00:12.500Z",
      resultMessage: "Ordered.",
      status: "success",
    });
    const [trace] = await pgliteDatabase
      .select()
      .from(browserTracesTable)
      .where(eq(browserTracesTable.sessionId, "worker-alice"));
    expect(trace).toMatchObject({
      durationMs: 12_500,
      resultMessage: "Ordered.",
      status: "success",
      task: "Order the blue mug",
    });
    const traceDomains = await pgliteDatabase
      .select()
      .from(browserTraceDomainsTable);
    expect(traceDomains).toHaveLength(1);
    expect(traceDomains[0]).toMatchObject({
      domain: "shop.example.com",
      traceSessionId: "worker-alice",
    });

    await browserTraces.recordBrowserTraceEvents(alice, "worker-alice", [
      {
        at: "2026-08-31T00:00:01.000Z",
        detail: "Order the blue mug",
        id: "evt_01",
        label: "Task received",
        type: "delivery.consumed",
      },
    ]);
    await browserTraces.recordBrowserTraceEvents(bob, "worker-alice", [
      {
        at: "2026-08-31T00:00:01.000Z",
        detail: "intrusion",
        id: "evt_02",
        label: "Task received",
        type: "delivery.consumed",
      },
    ]);
    const events = await browserTraces.listBrowserTraceEvents(
      alice,
      "worker-alice"
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: "evt_01", label: "Task received" });
    expect(
      await browserTraces.listBrowserTraceEvents(bob, "worker-alice")
    ).toEqual([]);

    const tracePage = await browserTraces.listBrowserTraces(alice);
    expect(tracePage.nextCursor).toBeNull();
    expect(tracePage.traces).toHaveLength(1);
    expect(tracePage.traces[0]).toMatchObject({
      domains: ["shop.example.com"],
      durationMs: 12_500,
      sessionId: "worker-alice",
      status: "success",
      task: "Order the blue mug",
    });
    expect((await browserTraces.listBrowserTraces(bob)).traces).toEqual([]);

    const login = {
      account: "alice@example.com",
      kind: "login" as const,
      label: "Alice",
      secret: serializeLoginVaultPayload({
        authentication: { password: "correct horse", type: "password" },
        identifier: { type: "email", value: "alice@example.com" },
        kind: "login",
        origin: "https://example.com",
        version: 2,
      }),
    };
    const enrollmentId = "58687cde-382b-40aa-b8dd-be8315da3770";
    await Promise.all([
      vault.saveVaultItems(alice, [login], enrollmentId),
      vault.saveVaultItems(alice, [login], enrollmentId),
    ]);
    const [aliceVaultItem] = await vault.listVaultItems(alice);
    expect(aliceVaultItem).toMatchObject({
      label: "Alice",
    });
    expect(
      await vault.readVaultItem(bob, aliceVaultItem?.id ?? "vault-alice")
    ).toBeUndefined();
    expect(await vault.listVaultItems(alice)).toHaveLength(1);
    expect(
      await vault.deleteVaultItem(bob, aliceVaultItem?.id ?? "vault-alice")
    ).toBe(false);

    const sharedSecretId = "00000000-0000-4000-8000-000000000099";
    await pgliteDatabase.insert(schema.encryptedSecrets).values([
      {
        workspaceId: alice.workspaceId,
        namespace: "vault",
        id: sharedSecretId,
        encryptedValue: "ciphertext-alice",
      },
      {
        workspaceId: bob.workspaceId,
        namespace: "vault",
        id: sharedSecretId,
        encryptedValue: "ciphertext-bob",
      },
    ]);
    expect(await secrets.readEncryptedSecret(alice, sharedSecretId)).toBe(
      "ciphertext-alice"
    );
    expect(await secrets.readEncryptedSecret(bob, sharedSecretId)).toBe(
      "ciphertext-bob"
    );
    await secrets.deleteEncryptedSecret(alice, sharedSecretId);
    expect(
      await secrets.readEncryptedSecret(alice, sharedSecretId)
    ).toBeUndefined();
    expect(await secrets.readEncryptedSecret(bob, sharedSecretId)).toBe(
      "ciphertext-bob"
    );

    expect(await settings.getGatewayModel(alice)).toBe("openai/test");
    expect(await settings.getGatewayModel(bob)).toBe(env.DEFAULT_GATEWAY_MODEL);
  }, 15_000);
});
