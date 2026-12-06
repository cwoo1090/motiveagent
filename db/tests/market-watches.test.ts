import { migrate } from "drizzle-orm/pglite/migrator";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it, vi } from "vitest";
import * as Database from "@db";
import type {
  claimMarketWatchValidations,
  createMarketWatch,
} from "@db/services/market-watches";
import type { AccessScope } from "@shared/identity/access-scope";
import type { MarketWatchRule } from "@shared/market-data/watch";
import * as schema from "../schema";

const rules = [
  { kind: "sec_filing", symbol: "NVDA", forms: ["8-K"] },
  {
    kind: "price_cross",
    symbol: "NVDA",
    market: "US",
    direction: "above",
    threshold: 100,
  },
] satisfies MarketWatchRule[];

it.each(rules)(
  "publishes one owned $kind alert with its verified result",
  verifyPublication,
  20_000
);

async function verifyPublication(rule: MarketWatchRule) {
  const client = new PGlite();
  const database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The PGlite driver implements the shared Drizzle query surface used by this focused test.
  const mock = vi
    .spyOn(Database, "db", "get")
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Both drivers implement the shared query builder.
    .mockReturnValue(database as never);
  try {
    const { ensureScope } = await import("@db/services/scope");
    const watches = await import("@db/services/market-watches");
    const { getPublishedChatFinding, listChatFindings } =
      await import("@db/services/chat-findings");
    const { runtimePersonalNoteNamespace } =
      await import("@shared/personal-memory/namespace");
    const owner = { workspaceId: "watch-owner", userId: "watch-user" };
    const other = { workspaceId: "other-owner", userId: "other-user" };
    await ensureScope(owner);
    await ensureScope(other);
    const now = new Date("2026-12-03T01:00:00Z");
    const sessionId = "watch-chat";
    await database.insert(schema.agentSessions).values({
      sessionId,
      workspaceId: owner.workspaceId,
      createdByUserId: owner.userId,
    });
    const options = {
      sessionId,
      requestKey: "call",
      channel: "web",
      topicId: 0,
      anchorId: "",
      language: "ko",
      mode: "once",
      rule,
    } satisfies Parameters<typeof watches.createMarketWatch>[1];
    const original = await watches.createMarketWatch(owner, options, now);
    expect((await watches.createMarketWatch(owner, options, now)).id).toBe(
      original.id
    );
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_sandbox_credentials_only");
    expect(
      (await watches.listMarketWatches(owner)).map(({ id }) => id)
    ).toEqual([original.id]);
    await expect(
      watches.updateMarketWatch(
        other,
        original.id,
        { status: "cancelled" },
        now
      )
    ).resolves.toBeNull();
    const claimWatch =
      rule.kind === "sec_filing"
        ? watches.claimMarketWatchValidations
        : watches.claimMarketWatches;
    let [claimed] = await claimWatch(now);
    expect(claimed?.id).toBe(original.id);
    if (!claimed) throw new Error("Expected a claimed watch.");
    await expect(claimWatch(now)).resolves.toEqual([]);
    if (rule.kind === "sec_filing")
      claimed = await validateRevisedRule(owner, claimed, now);
    expect(claimed.status).toBe("active");
    const result = {
      status: "observed",
      nextAt: now,
      alert: {
        key: "observation:123",
        text:
          rule.kind === "sec_filing"
            ? "NVDA · 8-K"
            : "NVDA가 $100 위로 올라섰어요.",
        evidence: {
          id: "observation:123",
          title: "NVDA",
          url:
            rule.kind === "sec_filing"
              ? "https://www.sec.gov/example"
              : "https://example.com/api-docs",
          at: now.toISOString(),
          source: rule.kind === "sec_filing" ? "SEC EDGAR" : "Data provider",
        },
      },
    } satisfies Parameters<typeof watches.finishMarketWatch>[1];
    await watches.finishMarketWatch(claimed, result, now);
    await watches.finishMarketWatch(claimed, result, now);
    const namespace = runtimePersonalNoteNamespace();
    expect(await watches.claimMarketWatchAlerts(now)).toEqual([]);
    const visible = await listChatFindings(namespace, owner, sessionId);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      text: result.alert.text,
      sourceUrl: rule.kind === "sec_filing" ? result.alert.evidence.url : "",
    });
    await expect(
      getPublishedChatFinding(namespace, owner, sessionId, visible[0]?.id ?? "")
    ).resolves.toMatchObject({ kind: "watch" });
    await expect(
      listChatFindings(namespace, other, sessionId)
    ).resolves.toEqual([]);
    expect((await watches.listMarketWatches(owner))[0]).toMatchObject({
      status: "completed",
      latestAlert: { delivery: "sent" },
    });

    if (rule.kind === "sec_filing")
      await verifyValidationCancellation(owner, options, original.id, now);
  } finally {
    vi.unstubAllEnvs();
    mock.mockRestore();
    await client.close();
  }
}

async function validateRevisedRule(
  owner: AccessScope,
  claimed: Awaited<ReturnType<typeof claimMarketWatchValidations>>[number],
  now: Date
) {
  const watches = await import("@db/services/market-watches");
  const { rule } = claimed;
  if (rule.kind !== "sec_filing")
    throw new Error("Expected an SEC filing rule.");
  expect(claimed.status).toBe("validating");
  await expect(watches.claimMarketWatches(now)).resolves.toEqual([]);
  const revisedRule = { ...rule, forms: [...rule.forms, "10-Q" as const] };
  await expect(
    watches.updateMarketWatch(owner, claimed.id, { rule: revisedRule }, now)
  ).resolves.toMatchObject({ status: "validating", revision: 1 });
  await watches.finishMarketWatchValidation(claimed, { rule }, now);
  expect((await watches.listMarketWatches(owner))[0]).toMatchObject({
    status: "validating",
    rule: revisedRule,
  });
  const [revised] = await watches.claimMarketWatchValidations(now);
  if (!revised) throw new Error("Expected the revised watch to be claimed.");
  expect(revised.rule).toEqual(revisedRule);
  await watches.finishMarketWatchValidation(
    revised,
    { rule: revised.rule },
    now
  );
  const [ready] = await watches.claimMarketWatches(now);
  if (!ready) throw new Error("Expected the activated watch.");
  return ready;
}

async function verifyValidationCancellation(
  owner: AccessScope,
  options: Parameters<typeof createMarketWatch>[1],
  originalId: string,
  now: Date
) {
  const watches = await import("@db/services/market-watches");
  const pending = await watches.createMarketWatch(
    owner,
    {
      ...options,
      requestKey: "cancel-while-validating",
    },
    now
  );
  const [attempt] = await watches.claimMarketWatchValidations(now);
  if (!attempt) throw new Error("Expected a pending validation.");
  expect(attempt.id).toBe(pending.id);
  await watches.finishMarketWatchValidation(
    attempt,
    { error: "Temporarily unavailable." },
    now
  );
  await expect(watches.claimMarketWatchValidations(now)).resolves.toEqual([]);
  const retryAt = new Date(now.getTime() + 60_000);
  const [retry] = await watches.claimMarketWatchValidations(retryAt);
  if (!retry) throw new Error("Expected a validation retry.");
  expect(retry).toMatchObject({ id: pending.id, validationAttempts: 1 });
  await expect(
    watches.updateMarketWatch(
      owner,
      pending.id,
      { status: "cancelled" },
      retryAt
    )
  ).resolves.toMatchObject({ status: "cancelled" });
  await watches.finishMarketWatchValidation(
    retry,
    { rule: options.rule },
    retryAt
  );
  await expect(watches.claimMarketWatches(retryAt)).resolves.toEqual([]);
  await expect(watches.claimMarketWatchValidations(retryAt)).resolves.toEqual(
    []
  );
  expect((await watches.listMarketWatches(owner)).map(({ id }) => id)).toEqual([
    originalId,
  ]);
}
