import type * as EveInstructions from "eve/instructions";
import type * as EveSkills from "eve/skills";
import { emptySessionView, foldEvents, type Fact } from "eve/events";
import { describe, expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";

vi.mock("eve/instructions", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveInstructions>())
);
vi.mock("eve/skills", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveSkills>())
);

import executionSafety from "@agent/instructions/10-execution-safety";
import roleInstructions from "@agent/instructions/20-role";
import workerCoordination from "@agent/instructions/25-worker-coordination";
import messageStyle from "@agent/instructions/30-message-style";
import browserCoordination from "@agent/skills/browser-coordination";

describe("agent instructions", () => {
  it.each([
    ["scheduled-worker", "isolated background session"],
    ["scheduled-result", "evaluating the completed outcome"],
    ["linq", "root coordinator"],
  ])("selects %s instructions for the current turn", async (role, phrase) => {
    const selected = await evaluateDynamic(
      roleInstructions,
      dynamicContext(role)
    );
    expect(selected?.content).toContain(phrase);
  });

  it("limits scheduled-result turns to reporting", async () => {
    const selected = await evaluateDynamic(
      roleInstructions,
      dynamicContext("scheduled-result")
    );
    expect(selected?.content).toContain(
      "Never invoke another agent, alter a schedule or profile, read or change vault contents, access an account"
    );
    expect(selected?.content).toContain(
      "call `request_vault_setup` with only the safe metadata"
    );
    expect(selected?.content).toContain(
      "After `send_message`, emit only `DELIVERY_COMPLETE`"
    );
  });

  it.each(["linq-message", "chat-task-worker"])(
    "uses the same research standards in %s mode",
    async (authenticator) => {
      const selected = await evaluateDynamic(
        roleInstructions,
        dynamicContext(authenticator)
      );
      expect(selected?.content).toContain("Prefer primary sources");
      expect(selected?.content).toContain("relevant saved preferences");
      expect(selected?.content).toContain(
        "begin with a public search for their full name as written"
      );
      expect(selected?.content).toContain(
        "identify it with public evidence before looking up its quote"
      );
      expect(selected?.content).toContain(
        "Link research findings to their supporting sources"
      );
      expect(selected?.content).toContain(
        "Apply the message-style source rules to market-data sources."
      );
      const style = await evaluateDynamic(
        messageStyle,
        dynamicContext(authenticator)
      );
      expect(style?.content).toContain(
        "use `keySources` for one original page actually used to support the main takeaway"
      );
    }
  );

  it.each(["authjs", "chat-task-worker"])(
    "carries the user's price criterion into %s chart decisions",
    async (authenticator) => {
      const selected = await evaluateDynamic(
        roleInstructions,
        dynamicContext(authenticator)
      );
      expect(selected?.content).toContain(
        "If the user cares only about the close, evaluate their rule using the close"
      );
      expect(selected?.content).toContain(
        "check that session's minute bars before describing the intraday path or timing"
      );
      expect(selected?.content).toContain(
        "Use a reference line only at an exact level the user stated for this instrument."
      );
      expect(selected?.content).toContain(
        "attach the ready chart via `chartId`"
      );
      expect(selected?.content).not.toContain("send_price_chart");
    }
  );

  it("omits execution safety from scheduled reports", async () => {
    expect(
      await evaluateDynamic(executionSafety, dynamicContext("scheduled-result"))
    ).toBeNull();
    const selected = await evaluateDynamic(
      executionSafety,
      dynamicContext("scheduled-worker")
    );
    expect(selected?.content).toContain("approval");
  });

  it.each([
    ["authjs", "channel:eve"],
    ["telegram-pilot", "channel:telegram"],
  ] as const)(
    "keeps chart selection visible before loading detailed chart-reading instructions in %s",
    async (authenticator, channel) => {
      const selected = await evaluateDynamic(
        roleInstructions,
        dynamicContext(authenticator, undefined, channel)
      );
      expect(selected?.content).toContain("matching pattern check");
      expect(selected?.content).not.toContain("indicatorHistory.warmupBars");
    }
  );

  it("guides both chat channels through progress, an ordered answer and a separate next question", async () => {
    const telegram = dynamicContext(
      "telegram-pilot",
      undefined,
      "channel:telegram"
    );
    const role = await evaluateDynamic(roleInstructions, telegram);
    const style = await evaluateDynamic(messageStyle, telegram);
    expect(role?.content).toContain("start the lookup in the same step");
    expect(style?.content).toContain("`bubbles` for distinct ideas");
    expect(style?.content).toContain(
      "Put one specific next question in `followUp`"
    );
    expect(style?.content).toContain("explicitly numbers-only answer");
    expect(style?.content).toContain("`singleMessage`");
  });

  it.each([
    [
      "channel:telegram",
      "telegram-pilot",
      "2026-12-03T15:10:11Z",
      "2026-12-04 00:10:11",
      "2026-12-03 10:10:11",
    ],
    [
      "channel:eve",
      "authjs",
      "2026-07-09T15:10:11Z",
      "2026-07-10 00:10:11",
      "2026-07-09 11:10:11",
    ],
  ] as const)(
    "passes Seoul and New York time across midnight in %s",
    async (channel, authenticator, utc, seoul, newYork) => {
      const selected = await evaluateDynamic(roleInstructions, {
        ...dynamicContext(authenticator, undefined, channel),
        now: new Date(utc),
      });

      expect(selected?.content).toContain(`${seoul} (Asia/Seoul)`);
      expect(selected?.content).toContain(`${newYork} (America/New_York)`);
    }
  );

  it("passes the previous human message time across midnight and skips background turns", async () => {
    const channel = "channel:telegram";
    const principal = { type: "user", id: "user-1" } as const;
    const facts: { at: string; fact: Fact }[] = [];
    function addTurn(
      id: string,
      follows: string | null,
      at: string,
      hook?: string
    ) {
      const turnFacts: Fact[] = [
        {
          type: "delivery.admitted",
          data: { deliveryId: id, principal, source: { channel, hook } },
        },
        {
          type: "turn.started",
          data: { turnId: id, follows, cause: { deliveryId: id } },
        },
        {
          type: "delivery.consumed",
          data: {
            deliveryId: id,
            turnId: id,
            parts: [{ kind: "text", text: "안녕하세요" }],
          },
        },
      ];
      if (id !== "turn-1")
        turnFacts.push({
          type: "turn.settled",
          data: { turnId: id, outcome: "completed", reply: [] },
        });
      facts.push(...turnFacts.map((fact) => ({ at, fact })));
    }
    addTurn("yesterday", null, "2026-12-03T14:00:00Z");
    addTurn(
      "background",
      "yesterday",
      "2026-12-03T15:00:00Z",
      "scheduled-review"
    );
    addTurn("turn-1", "background", "2026-12-03T15:10:00Z");
    const view = foldEvents(
      emptySessionView(),
      facts.map(({ at, fact }, line) =>
        Object.assign(fact, {
          meta: { at, position: { line, index: 0 }, endOfLine: true },
        })
      )
    );
    const selected = await evaluateDynamic(roleInstructions, {
      ...dynamicContext("telegram-pilot", undefined, channel),
      now: new Date("2026-12-03T15:10:00Z"),
      view,
    });
    expect(selected?.content).toContain(
      "Previous message from this user in this conversation: 2026-12-03 23:00:00 (Asia/Seoul) and 2026-12-03 09:00:00 (America/New_York)."
    );
  });

  it("keeps public source verification in the Telegram worker's available tools", async () => {
    const original = dynamicContext("chat-task-worker");
    const prior = original.session.auth.current;
    if (!prior) throw new Error("Expected an authenticated worker.");
    const caller = {
      ...prior,
      attributes: { ...prior.attributes, conversationChannel: "telegram" },
    };
    const telegram = await evaluateDynamic(roleInstructions, {
      ...original,
      channel: { kind: "channel:chat-task", metadata: {} },
      session: {
        ...original.session,
        auth: { current: caller, initiator: caller },
      },
    });
    expect(telegram?.content).toContain(
      "public search, web_fetch, filing reads"
    );
    expect(telegram?.content).not.toContain("run_browser");
    const web = await evaluateDynamic(roleInstructions, original);
    expect(web?.content).toContain(
      "Delegate interactive browsing to `run_browser`"
    );
  });

  it("avoids tool approval loops and keeps Link purchases unavailable", async () => {
    const selected = await evaluateDynamic(
      executionSafety,
      dynamicContext("linq-message")
    );
    expect(selected?.content).toContain(
      "Tools run without a separate Eve approval step"
    );
    expect(selected?.content).toContain(
      "Link purchases are temporarily unavailable"
    );
    expect(selected?.content).not.toContain("approval in Link");
    expect(selected?.content).not.toContain("native approval card");
  });

  it("treats personal information as recalled context instead of a read tool", async () => {
    const selected = await evaluateDynamic(
      roleInstructions,
      dynamicContext("linq-message")
    );
    expect(selected?.content).toContain(
      "never call `personal_info__update` to read it"
    );
    expect(selected?.content).toContain(
      "say plainly when a requested value is not present"
    );
    expect(selected?.content).toContain(
      "never import third-party claims or task details into those slots"
    );
  });

  it("omits message style from scheduled workers", async () => {
    expect(
      await evaluateDynamic(messageStyle, dynamicContext("scheduled-worker"))
    ).toBeNull();
    const selected = await evaluateDynamic(
      messageStyle,
      dynamicContext("scheduled-result")
    );
    expect(selected?.content).toContain("natural text message");
  });

  it("uses the same result-first guidance for direct Telegram and rewritten scheduled alerts", async () => {
    const direct = await evaluateDynamic(
      roleInstructions,
      dynamicContextFor({
        auth: {
          current: {
            attributes: { conversationChannel: "telegram" },
            authenticator: "scheduled-worker",
            principalId: "telegram:123",
            principalType: "user",
          },
          initiator: null,
        },
        channel: { kind: "channel:scheduled-run", metadata: {} },
      })
    );
    const rewritten = await evaluateDynamic(
      messageStyle,
      dynamicContext("scheduled-result")
    );
    for (const instructions of [direct, rewritten]) {
      expect(instructions?.content).toContain("Start with the outcome.");
      expect(instructions?.content).toContain("Keep lookup and recheck steps");
      expect(instructions?.content).not.toContain(
        "Put one specific next question"
      );
    }
    expect(direct?.content).toContain(
      "Decide whether the result warrants a message before creating an attachment."
    );
    expect(direct?.content).toContain("materially clarifies the result");
  });

  it("shares the exact browser contract with scheduled workers", async () => {
    const selections = await Promise.all(
      ["linq", "scheduled-worker"].map((authenticator) =>
        evaluateDynamic(workerCoordination, dynamicContext(authenticator))
      )
    );
    for (const selected of selections) {
      expect(selected?.content).toContain(
        "tool supplies the required structured completion schema"
      );
      expect(selected?.content).toContain(
        "using the completion tool Eve supplies"
      );
    }

    expect(
      await evaluateDynamic(
        workerCoordination,
        dynamicContext("scheduled-result")
      )
    ).toBeNull();
  });

  it("gives web and Telegram the same interactive role, voice and worker instructions", async () => {
    const web = dynamicContext("authjs", undefined, "channel:eve");
    const telegram = dynamicContext("telegram", undefined, "channel:telegram");
    await Promise.all(
      [executionSafety, roleInstructions, workerCoordination, messageStyle].map(
        async (part) => {
          const [left, right] = await Promise.all([
            evaluateDynamic(part, web),
            evaluateDynamic(part, telegram),
          ]);
          expect(right?.content).toBe(left?.content);
        }
      )
    );
  });

  it("loads detailed browser coordination only on demand in interactive WebChat", async () => {
    const web = dynamicContext("authjs", undefined, "channel:eve");
    const instructions = await evaluateDynamic(workerCoordination, web);
    const skill = await evaluateDynamic(browserCoordination, web);
    expect(instructions?.content).toContain("eve__skill");
    expect(instructions?.content).not.toContain("Needs vault setup:");
    expect(skill?.content).toContain("Needs vault setup:");
    expect(skill?.content).toContain("structured completion schema");
    expect(skill?.content).toContain("eve__task_cancel");
    expect(
      await evaluateDynamic(browserCoordination, dynamicContext("linq"))
    ).toBeNull();
    expect(
      await evaluateDynamic(
        browserCoordination,
        dynamicContext("authjs", "chat-task-worker", "channel:eve")
      )
    ).toBeNull();
  });

  it("reports Link purchases as temporarily unavailable while Link is disabled", async () => {
    const selected = await evaluateDynamic(
      workerCoordination,
      dynamicContext("linq")
    );
    expect(selected?.content).toContain(
      "Link purchases are temporarily unavailable"
    );
    expect(selected?.content).toContain(
      "do not tell the browser worker to use Link or `fill_from_link`"
    );
    expect(selected?.content).not.toContain("link__create_spend_request");
    expect(selected?.content).not.toContain("merchant_url");
    expect(selected?.content).toContain(
      "unless the worker's latest result says it kept the browser open"
    );
  });

  it("keeps resumed scheduled turns in worker mode", async () => {
    const selected = await evaluateDynamic(
      roleInstructions,
      dynamicContext("linq-message", "scheduled-worker")
    );
    expect(selected?.content).toContain("isolated background session");
  });
});

function dynamicContext(
  authenticator: string,
  initiatorAuthenticator?: string,
  channel: "channel:eve" | "channel:linq" | "channel:telegram" = "channel:linq"
) {
  return dynamicContextFor({
    auth: {
      current: {
        attributes: {},
        authenticator,
        principalId: "user-1",
        principalType: "user",
      },
      initiator:
        initiatorAuthenticator === undefined
          ? null
          : {
              attributes: {},
              authenticator: initiatorAuthenticator,
              principalId: "user-1",
              principalType: "user",
            },
    },
    channel: { kind: channel, metadata: {} },
    sessionId: "session-1",
  });
}
