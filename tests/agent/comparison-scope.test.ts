import type * as EveContext from "eve/context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  comparisonScopeSchema,
  type ComparisonScope,
} from "@shared/chat/message-delivery";
import {
  comparisonSlots,
  readComparisonScope,
  rememberComparisonScope,
  validateComparisonCoverage,
} from "@agent/lib/comparison-scope";
import { dynamicContextFor } from "@tests/helpers/dynamic";

type ScopeSnapshot = { revision: number; scope: ComparisonScope | null } | null;
const memory = vi.hoisted(() => {
  let value: ScopeSnapshot = null;
  return {
    get() {
      return value;
    },
    update(fn: (current: ScopeSnapshot) => ScopeSnapshot) {
      value = fn(value);
    },
  };
});
vi.mock("eve/context", async (importOriginal) => ({
  ...(await importOriginal<typeof EveContext>()),
  defineState: () => memory,
}));

const scope: ComparisonScope = {
  subjects: [
    { subject: "AMD", periods: ["Q-0", "Q-1"] },
    { subject: "NVIDIA", periods: ["Q-0", "Q-1"] },
  ],
  includeDrivers: true,
};
const rows = [
  { slotId: "1.1", period: "2026-Q3" },
  { slotId: "1.2", period: "2026-Q2" },
  { slotId: "2.1", period: "2027-Q1" },
  { slotId: "2.2", period: "2026-Q4" },
];

describe("comparison scope", () => {
  it("allocates distinct slots and accepts each subject's fiscal calendar", () => {
    expect(comparisonSlots(scope).map((s) => s.slotId)).toEqual([
      "1.1",
      "1.2",
      "2.1",
      "2.2",
    ]);
    expect(() => {
      validateComparisonCoverage(scope, rows.toReversed(), []);
    }).not.toThrow();
  });
  it("requires every slot to have one result or one specific gap", () => {
    expect(() => {
      validateComparisonCoverage(scope, rows.slice(0, 1), []);
    }).toThrow(/1\.2.*2\.1.*2\.2/u);
    expect(() => {
      validateComparisonCoverage(scope, rows.slice(1), [{ slotId: "1.1" }]);
    }).not.toThrow();
    expect(() => {
      validateComparisonCoverage(scope, [], rows);
    }).not.toThrow();
    expect(() => {
      validateComparisonCoverage(scope, rows, [{ slotId: "1.1" }]);
    }).toThrow(/Duplicate.*1\.1/u);
    expect(() => {
      validateComparisonCoverage(scope, rows, [{ slotId: "2.3" }]);
    }).toThrow(/Unknown.*2\.3/u);
  });
  it("rejects duplicate and skipped periods even with distinct slot IDs", () => {
    expect(() => {
      validateComparisonCoverage(
        scope,
        [...rows.slice(0, 3), { slotId: "2.2", period: "Q1 FY27" }],
        []
      );
    }).toThrow(/Duplicate reporting period/u);
    expect(() => {
      validateComparisonCoverage(
        scope,
        [...rows.slice(0, 3), { slotId: "2.2", period: "2026-Q3" }],
        []
      );
    }).toThrow(/offset/u);
    expect(() => {
      validateComparisonCoverage(
        scope,
        [...rows.slice(0, 3), { slotId: "2.2", period: "2027-Q2" }],
        []
      );
    }).toThrow(/offset/u);
  });
  it("validates explicit periods and preserves calendar granularity", () => {
    const exact = {
      subjects: [
        {
          subject: "One",
          periods: ["2027-Q1", "M-1", "M-3", "2025", "2026-06-30", "2025-H2"],
        },
      ],
    };
    const valid = [
      "Q1 FY27",
      "2026-12",
      "2026-10",
      "FY2025",
      "2026-06-30",
      "H2 FY25",
    ].map((period, i) => ({ period, slotId: `1.${String(i + 1)}` }));
    expect(() => {
      validateComparisonCoverage(exact, valid, []);
    }).not.toThrow();
    expect(() => {
      validateComparisonCoverage(
        exact,
        [{ slotId: "1.1", period: "2027-Q2" }, ...valid.slice(1)],
        []
      );
    }).toThrow(/requires One 2027-Q1/u);
    expect(() => {
      validateComparisonCoverage(
        exact,
        [{ slotId: "1.2", period: "2027-Q2" }, ...valid.slice(2)],
        [{ slotId: "1.1" }]
      );
    }).toThrow(/requires M-1/u);
  });
  it("rejects duplicate subject/period requests and invalid calendar dates", () => {
    const [amd] = scope.subjects;
    expect(
      comparisonScopeSchema.safeParse({
        subjects: [amd, { ...amd, subject: "Ａｍｄ" }],
      }).success
    ).toBe(false);
    for (const periods of [["Q-0", "Q-0"], ["2026-02-30"], ["2026-Q5"], []])
      expect(
        comparisonScopeSchema.safeParse({
          subjects: [{ subject: "AMD", periods }],
        }).success
      ).toBe(false);
  });
});

function workerContext(
  value?: string,
  authenticator = "chat-task-worker",
  revision = 0
) {
  return dynamicContextFor({
    auth: {
      initiator: null,
      current: {
        authenticator,
        principalId: "user",
        principalType: "user",
        attributes:
          value === undefined
            ? {}
            : { comparisonScope: value, chatTaskRevision: String(revision) },
      },
    },
  });
}

describe("comparison scope across worker revisions", () => {
  beforeEach(() => {
    memory.update(() => null);
  });
  it("preserves, replaces, then clears the worker's active scope across steer deliveries", () => {
    const start = workerContext(JSON.stringify(scope));
    const inherit = workerContext("inherit");
    rememberComparisonScope(start);
    rememberComparisonScope(inherit);
    expect(readComparisonScope(inherit)).toEqual(scope);
    const changed = { subjects: [{ subject: "NVIDIA", periods: ["Y-0"] }] };
    rememberComparisonScope(workerContext(JSON.stringify(changed)));
    expect(readComparisonScope(inherit)).toEqual(changed);
    rememberComparisonScope(workerContext("none", "chat-task-worker", 2));
    rememberComparisonScope(start);
    expect(readComparisonScope(inherit)).toBeUndefined();
  });
  it("ignores ordinary chat and legacy sessions; malformed scoped auth fails closed", () => {
    expect(readComparisonScope(workerContext())).toBeUndefined();
    rememberComparisonScope(workerContext(JSON.stringify(scope), "authjs"));
    expect(memory.get()).toBeNull();
    expect(() => readComparisonScope(workerContext("{"))).toThrow(SyntaxError);
  });
});
