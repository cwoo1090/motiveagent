import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  agentSessions,
  db,
  marketWatchAlerts as alerts,
  marketWatches as watches,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type {
  MarketWatchAlert,
  MarketWatchState,
} from "@shared/market-data/watch";
import { marketWatchNeedsValidation } from "@shared/market-data/watch";
import { runtimePersonalNoteNamespace } from "@shared/personal-memory/namespace";

type Watch = typeof watches.$inferSelect;

function startingStatus(rule: Watch["rule"]) {
  return marketWatchNeedsValidation(rule) ? "validating" : "active";
}

function owned(scope: AccessScope) {
  return and(
    eq(watches.namespace, runtimePersonalNoteNamespace()),
    eq(watches.workspaceId, scope.workspaceId),
    eq(watches.userId, scope.userId)
  );
}

export async function createMarketWatch(
  scope: AccessScope,
  input: Pick<
    Watch,
    | "sessionId"
    | "channel"
    | "topicId"
    | "anchorId"
    | "requestKey"
    | "language"
    | "mode"
    | "rule"
  > &
    Partial<Pick<Watch, "alertContext" | "timeZone">>,
  now = new Date()
) {
  const [session] = await db
    .select({ id: agentSessions.sessionId })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.sessionId, input.sessionId),
        eq(agentSessions.workspaceId, scope.workspaceId),
        eq(agentSessions.createdByUserId, scope.userId)
      )
    )
    .limit(1);
  if (!session) throw new Error("The originating conversation is unavailable.");
  const [watch] = await db
    .insert(watches)
    .values({
      ...scope,
      ...input,
      namespace: runtimePersonalNoteNamespace(),
      status: startingStatus(input.rule),
      armedAt: now,
      nextCheckAt: now,
    })
    .onConflictDoNothing({
      target: [
        watches.namespace,
        watches.workspaceId,
        watches.userId,
        watches.requestKey,
      ],
    })
    .returning();
  if (watch) return watch;
  const [existing] = await db
    .select()
    .from(watches)
    .where(and(owned(scope), eq(watches.requestKey, input.requestKey)))
    .limit(1);
  if (!existing) throw new Error("The watch could not be saved.");
  return existing;
}

export async function listMarketWatches(scope: AccessScope) {
  const latest = db
    .select({
      text: alerts.text,
      delivery: alerts.delivery,
      at: alerts.createdAt,
    })
    .from(alerts)
    .where(eq(alerts.watchId, watches.id))
    .orderBy(desc(alerts.createdAt), desc(alerts.id))
    .limit(1)
    .as("latest_alert");
  return db
    .select({
      id: watches.id,
      channel: watches.channel,
      rule: watches.rule,
      mode: watches.mode,
      status: watches.status,
      validationError: watches.validationError,
      lastCheckAt: watches.lastCheckAt,
      lastCheck: watches.lastCheck,
      nextCheckAt: watches.nextCheckAt,
      latestAlert: {
        text: latest.text,
        delivery: latest.delivery,
        at: latest.at,
      },
    })
    .from(watches)
    .leftJoinLateral(latest, sql`true`)
    .where(
      and(
        owned(scope),
        inArray(watches.status, [
          "validating",
          "validation_failed",
          "active",
          "paused",
          "completed",
        ])
      )
    )
    .orderBy(desc(watches.armedAt))
    .limit(50);
}

export async function updateMarketWatch(
  scope: AccessScope,
  id: string,
  input: {
    status?: "active" | "paused" | "cancelled";
    rule?: Watch["rule"];
    alertContext?: Watch["alertContext"];
    timeZone?: Watch["timeZone"];
  },
  now = new Date()
) {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(watches)
      .where(and(owned(scope), eq(watches.id, id)))
      .for("update");
    if (
      !current ||
      current.status === "cancelled" ||
      current.status === "completed"
    )
      return null;
    const resuming =
      input.status === "active" &&
      (current.status === "paused" || current.status === "validation_failed");
    const reset = Boolean(input.rule) || resuming;
    let status: Watch["status"] = current.status;
    if (input.status === "paused" || input.status === "cancelled") {
      status = input.status;
    } else if (reset && (current.status !== "paused" || resuming)) {
      status = startingStatus(input.rule ?? current.rule);
    }
    const restart = reset || status !== current.status;
    if (
      !restart &&
      input.alertContext === undefined &&
      input.timeZone === undefined
    )
      return current;
    const [watch] = await tx
      .update(watches)
      .set({
        status,
        ...(input.rule && { rule: input.rule }),
        ...((input.rule !== undefined || input.alertContext !== undefined) && {
          alertContext: input.alertContext ?? null,
        }),
        ...(input.timeZone !== undefined && { timeZone: input.timeZone }),
        ...(reset && {
          state: {},
          armedAt: now,
          nextCheckAt: now,
          lastCheckAt: null,
          lastCheck: null,
        }),
        ...(restart && {
          validationAttempts: 0,
          validationError: null,
          lease: null,
          leaseUntil: null,
          revision: current.revision + 1,
        }),
      })
      .where(eq(watches.id, id))
      .returning();
    if (restart)
      await tx
        .update(alerts)
        .set({ delivery: "suppressed" })
        .where(and(eq(alerts.watchId, id), eq(alerts.delivery, "pending")));
    return watch ?? null;
  });
}

export function claimMarketWatches(now: Date) {
  return claimDueWatches(now, "active", 24);
}

export function claimMarketWatchValidations(now: Date) {
  return claimDueWatches(now, "validating", 8);
}

async function claimDueWatches(
  now: Date,
  status: "active" | "validating",
  limit: number
) {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: watches.id })
      .from(watches)
      .where(
        and(
          eq(watches.namespace, runtimePersonalNoteNamespace()),
          eq(watches.status, status),
          lte(watches.nextCheckAt, now),
          or(isNull(watches.leaseUntil), lte(watches.leaseUntil, now))
        )
      )
      .orderBy(asc(watches.nextCheckAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return tx
      .update(watches)
      .set({
        lease: randomUUID(),
        leaseUntil: new Date(now.getTime() + 120_000),
      })
      .where(
        inArray(
          watches.id,
          due.map(({ id }) => id)
        )
      )
      .returning();
  });
}

export async function finishMarketWatchValidation(
  watch: Watch,
  result: { rule: Watch["rule"]; state?: Watch["state"] } | { error: string },
  now = new Date()
) {
  if (!watch.lease) return;
  const failures = watch.validationAttempts + 1;
  await db
    .update(watches)
    .set({
      ...("error" in result
        ? {
            status: failures >= 3 ? "validation_failed" : "validating",
            validationAttempts: failures,
            validationError: result.error,
            nextCheckAt: new Date(now.getTime() + 60_000),
          }
        : {
            status: "active",
            rule: result.rule,
            state: result.state ?? {},
            validationAttempts: 0,
            validationError: null,
            armedAt: now,
            nextCheckAt: now,
          }),
      lease: null,
      leaseUntil: null,
    })
    .where(
      and(
        eq(watches.id, watch.id),
        eq(watches.status, "validating"),
        eq(watches.revision, watch.revision),
        eq(watches.lease, watch.lease)
      )
    );
}

export async function finishMarketWatch(
  watch: Watch,
  result: {
    state?: MarketWatchState;
    status: NonNullable<Watch["lastCheck"]>;
    alert?: MarketWatchAlert;
    nextAt: Date;
  },
  now: Date
) {
  const { lease } = watch;
  if (!lease) return;
  await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(watches)
      .set({
        ...(result.state && { state: result.state }),
        lastCheck: result.status,
        lastCheckAt: now,
        nextCheckAt: result.nextAt,
        lease: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(watches.id, watch.id),
          eq(watches.lease, lease),
          eq(watches.status, "active")
        )
      )
      .returning({ id: watches.id });
    if (!updated || !result.alert) return;
    const inserted = await tx
      .insert(alerts)
      .values({
        ...result.alert,
        key: `${String(watch.revision)}:${result.alert.key}`,
        watchId: watch.id,
        createdAt: now,
        sendAt: now,
        delivery: watch.channel === "web" ? "sent" : "pending",
      })
      .onConflictDoNothing({ target: [alerts.watchId, alerts.key] })
      .returning({ id: alerts.id });
    if (inserted.length && watch.mode === "once") {
      await tx
        .update(watches)
        .set({ status: "completed" })
        .where(eq(watches.id, watch.id));
    }
  });
}

export async function claimMarketWatchAlerts(now: Date) {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ alert: alerts, watch: watches })
      .from(alerts)
      .innerJoin(watches, eq(watches.id, alerts.watchId))
      .where(
        and(
          eq(watches.namespace, runtimePersonalNoteNamespace()),
          eq(alerts.delivery, "pending"),
          lte(alerts.sendAt, now)
        )
      )
      .orderBy(asc(alerts.sendAt))
      .limit(8)
      .for("update", { of: alerts, skipLocked: true });
    if (due.length)
      await tx
        .update(alerts)
        .set({
          sendAt: new Date(now.getTime() + 120_000),
          attempts: sql`${alerts.attempts} + 1`,
        })
        .where(
          inArray(
            alerts.id,
            due.map(({ alert }) => alert.id)
          )
        );
    return due;
  });
}

export async function settleMarketWatchAlert(
  id: string,
  attempt: number,
  from: "pending" | "uncertain",
  to: typeof alerts.$inferSelect.delivery,
  sendAt = new Date()
) {
  const changed = await db
    .update(alerts)
    .set({ delivery: to, sendAt })
    .where(
      and(
        eq(alerts.id, id),
        eq(alerts.attempts, attempt),
        eq(alerts.delivery, from)
      )
    )
    .returning({ id: alerts.id });
  return changed.length > 0;
}
