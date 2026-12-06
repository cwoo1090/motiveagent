import { defineState } from "eve/context";
import { z } from "zod";
import {
  storedComparisonScopeSchema,
  type ComparisonScope,
} from "@shared/chat/message-delivery";
import type { AgentModeContext } from "./mode";

// Each worker session owns one task. A steer may replace its scope mid-turn.
const currentScope = defineState<{
  revision: number;
  scope: ComparisonScope | null;
} | null>("openinstinct.comparison-scope", () => null);

export function readComparisonScope({ session }: AgentModeContext) {
  const caller = session.auth.current ?? session.auth.initiator;
  if (caller?.authenticator !== "chat-task-worker") return undefined;
  const raw = caller.attributes.comparisonScope;
  if (raw === "inherit") return currentScope.get()?.scope ?? undefined;
  if (raw === undefined || raw === "none") return undefined;
  return storedComparisonScopeSchema.parse(JSON.parse(z.string().parse(raw)));
}

export function rememberComparisonScope(context: AgentModeContext) {
  const caller = context.session.auth.current ?? context.session.auth.initiator;
  if (caller?.authenticator !== "chat-task-worker") return;
  const raw = caller.attributes.comparisonScope;
  if (raw === undefined) return;
  const revision = z.coerce
    .number()
    .int()
    .nonnegative()
    .parse(caller.attributes.chatTaskRevision);
  const replacement =
    raw === "inherit" ? null : (readComparisonScope(context) ?? null);
  currentScope.update((previous) => {
    if (previous && previous.revision > revision) return previous;
    return {
      revision,
      scope: raw === "inherit" ? (previous?.scope ?? null) : replacement,
    };
  });
}

export function comparisonSlots(scope: ComparisonScope) {
  return scope.subjects.flatMap(({ subject, periods }, subjectIndex) =>
    periods.map((requestedPeriod, periodIndex) => ({
      slotId: `${String(subjectIndex + 1)}.${String(periodIndex + 1)}`,
      subject,
      requestedPeriod,
    }))
  );
}

function fiscalPeriod(text: string) {
  const period = text.normalize("NFKC").trim().toUpperCase();
  const compact = period.replace(/[\s_-]/gu, "");
  const forwards = /^(?:FY)?(\d{4}|\d{2})(Q[1-4]|H[12])$/u.exec(compact);
  const backwards = forwards
    ? null
    : /^(Q[1-4]|H[12])(?:FY)?(\d{4}|\d{2})$/u.exec(compact);
  const year = forwards?.[1] ?? backwards?.[2];
  const part = forwards?.[2] ?? backwards?.[1];
  if (year && part) {
    const fiscalYear = year.length === 2 ? 2000 + Number(year) : Number(year);
    const unit = part[0];
    return {
      key: `${String(fiscalYear)}-${part}`,
      unit,
      order: fiscalYear * (unit === "Q" ? 4 : 2) + Number(part.slice(1)),
    };
  }
  if (/^(?:FY\s*)?\d{4}$/u.test(period)) {
    const number = Number(period.slice(-4));
    return { key: String(number), unit: "Y", order: number };
  }
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)) {
    return {
      key: period,
      unit: "M",
      order: Number(period.slice(0, 4)) * 12 + Number(period.slice(5)),
    };
  }
  if (z.iso.date().safeParse(period).success) {
    return { key: period, unit: "D", order: Date.parse(period) };
  }
  throw new Error(
    `Unrecognized reporting period "${text}". Use YYYY-Qn, YYYY-Hn, YYYY-MM, YYYY, or an ISO date.`
  );
}

export function validateComparisonCoverage(
  scope: ComparisonScope,
  rows: readonly { slotId: string; period: string }[],
  gaps: readonly { slotId: string }[]
) {
  const expected = new Map(
    comparisonSlots(scope).map((slot) => [slot.slotId, slot])
  );
  const seen = new Set<string>();
  const periods = new Map<string, Set<string>>();
  const anchors = new Map<string, number>();

  function takeSlot(id: string) {
    const slot = expected.get(id);
    if (!slot) throw new Error(`Unknown comparison slot ${id}.`);
    if (seen.has(id))
      throw new Error(
        `Duplicate comparison slot ${id} (${slot.subject}, ${slot.requestedPeriod}). Return one result or gap per slot.`
      );
    seen.add(id);
    return slot;
  }

  for (const row of rows) {
    const slot = takeSlot(row.slotId);
    const actual = fiscalPeriod(row.period);
    const issuerPeriods = periods.get(slot.subject) ?? new Set<string>();
    if (issuerPeriods.has(actual.key))
      throw new Error(
        `Duplicate reporting period ${actual.key} for ${slot.subject}.`
      );
    issuerPeriods.add(actual.key);
    periods.set(slot.subject, issuerPeriods);
    const relative = /^([QMYH])-(\d+)$/u.exec(slot.requestedPeriod);
    if (!relative) {
      if (actual.key !== fiscalPeriod(slot.requestedPeriod).key) {
        throw new Error(
          `Slot ${slot.slotId} requires ${slot.subject} ${slot.requestedPeriod}; received ${row.period}.`
        );
      }
      continue;
    }
    const unit = relative[1];
    if (actual.unit !== unit)
      throw new Error(
        `Slot ${slot.slotId} requires ${slot.requestedPeriod}; received ${row.period}.`
      );
    const anchorKey = JSON.stringify([slot.subject, unit]);
    const anchor = actual.order + Number(relative[2]);
    if (anchors.has(anchorKey) && anchors.get(anchorKey) !== anchor) {
      throw new Error(
        `The periods for ${slot.subject} do not match their requested reporting offsets. Check slot ${slot.slotId} (${slot.requestedPeriod}).`
      );
    }
    anchors.set(anchorKey, anchor);
  }
  for (const gap of gaps) takeSlot(gap.slotId);
  const missing = [...expected.values()].filter(
    (slot) => !seen.has(slot.slotId)
  );
  if (missing.length) {
    throw new Error(
      `Missing comparison slots: ${missing.map((s) => `${s.slotId} (${s.subject}, ${s.requestedPeriod})`).join(", ")}. Provide each result or its own verification gap.`
    );
  }
}
