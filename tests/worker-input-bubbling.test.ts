import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import browserAgent from "@agent/subagents/browser-agent/agent";

vi.mock("@shared/environment", () => ({
  env: { OPENROUTER_API_KEY: "test-openrouter-key" },
}));

describe("worker input bubbling", () => {
  it("keeps native questions disabled inside browser workers", () => {
    expect(
      existsSync("agent/subagents/browser-agent/tools/ask_question.ts")
    ).toBe(false);
  });

  it("routes the browser worker through OpenRouter Muse Ember", () => {
    expect(browserAgent).toMatchObject({
      model: { modelId: "meta/muse-ember", provider: "openrouter" },
      modelContextWindowTokens: 1_048_576,
      tool: false,
    });
  });

  it("ends the worker turn and routes the answer through its task id", () => {
    const instructions = readFileSync(
      "agent/instructions/content/interactive-browser.md",
      "utf8"
    );
    const workerInstructions = readFileSync(
      "agent/subagents/browser-agent/instructions.md",
      "utf8"
    );

    expect(instructions).toContain(
      "continue that worker with its `run_browser` `taskId`"
    );
    expect(instructions).toContain(
      "For a fallback `Needs user input:` blocker"
    );
    expect(instructions).toContain(
      "check that the worker tried compatible vault items"
    );
    expect(workerInstructions).toContain(
      "Before returning `Needs user input:` or `Needs vault setup:`"
    );
    expect(workerInstructions).toContain("select the relevant compatible item");
    expect(workerInstructions).toContain(
      "structured completion tool Eve supplies"
    );
    expect(workerInstructions).toContain(
      "Follow the structured completion tool's instructions"
    );
  });
});
