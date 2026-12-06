import { afterAll, expect, it, vi } from "vitest";
import type * as EveSkills from "eve/skills";
import {
  dynamicContextFor,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";

vi.mock("eve/skills", async (original) =>
  withEvaluableDynamic(await original<typeof EveSkills>())
);

afterAll(() => {
  vi.unstubAllEnvs();
});

it.each([
  ["1.1.1.1", "Motive's configured Toss API caller IP is 1.1.1.1."],
  ["", "leave the allowed IP list unchanged"],
])(
  "resolves the Toss registration step for caller IP '%s'",
  async (ip, step) => {
    vi.resetModules();
    vi.stubEnv("TOSS_API_EGRESS_IP", ip);
    const { default: skill } =
      await import("@agent/subagents/browser-agent/skills/connect-toss-securities");
    const resolved = await evaluateDynamic(skill, dynamicContextFor());
    expect(resolved?.content).toContain(step);
    expect(resolved?.content).toContain(
      "https://www.tossinvest.com/open-api/landing"
    );
    expect(resolved?.content).toContain("Client ID and Client Secret");
    expect(resolved?.content).not.toContain("save_issued_credential");
  }
);
