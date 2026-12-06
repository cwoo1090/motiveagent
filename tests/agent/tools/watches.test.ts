import type * as EveTools from "eve/tools";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);

it("exposes a small provider schema and validates the decoded watch rule", async () => {
  const { default: watches } = await import("@agent/tools/watches");
  const owner = accessScopeForUser("better-auth:watch-test");
  const principal = {
    authenticator: "authjs",
    principalType: "user" as const,
    principalId: owner.userId,
    attributes: { workspaceId: owner.workspaceId },
  };
  const tools = await evaluateDynamic(
    watches,
    dynamicContextFor({ auth: { current: principal, initiator: principal } })
  );
  const { inputSchema } = dynamicTool(tools, "watches_create");
  if (!(inputSchema instanceof z.ZodType))
    throw new Error("Expected the watch input decoder.");

  expect(z.toJSONSchema(inputSchema, { io: "input" })).toMatchObject({
    type: "object",
    properties: { rule: { type: "string" }, pythonScript: { type: "string" } },
  });
  const rule = {
    kind: "python",
    symbol: "005930",
    market: "KR",
    evaluation: "1m",
    label: "저점 회복",
    lookback: { "1m": 3 },
  };
  const pythonScript =
    "bars = load_rows(0)['bars']['1m']\nemit({'matched': len(bars) == 3, 'evidence': []})";
  expect(
    inputSchema.parse({
      rule: JSON.stringify(rule),
      pythonScript,
      title: "저점 회복",
      language: "ko",
    })
  ).toMatchObject({ rule: { ...rule, script: pythonScript }, mode: "once" });
  expect(
    inputSchema.safeParse({ rule: "{", title: "저점 회복", language: "ko" })
      .success
  ).toBe(false);
  expect(
    inputSchema.safeParse({
      rule: JSON.stringify(rule),
      title: "저점 회복",
      language: "ko",
    }).success
  ).toBe(false);
  expect(
    inputSchema.safeParse({
      rule: JSON.stringify({ ...rule, lookback: {} }),
      pythonScript,
      title: "저점 회복",
      language: "ko",
    }).success
  ).toBe(false);

  expect(
    inputSchema.parse({
      rule: JSON.stringify({
        kind: "dart_filing",
        company: "알멕",
        titleContains: ["공급계약"],
        corrections: "only",
      }),
      title: "공급계약 정정 공시",
      language: "ko",
    })
  ).toMatchObject({
    rule: { kind: "dart_filing", company: "알멕", corrections: "only" },
    mode: "once",
  });
});
