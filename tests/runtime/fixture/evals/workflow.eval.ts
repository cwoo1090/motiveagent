import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import { equals } from "eve/evals/expect";
import type { SessionStreamEvent } from "eve/client";
import { taskCompletionOutputSchema } from "@agent/subagents/browser-agent/lib/completion";

const verifiedCompletion = {
  images: [],
  status: "success",
  message: "Verified fixture outcome",
};

async function waitForToolMarker(
  sessionId: string,
  marker: "started" | "aborted",
  signal: AbortSignal
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  // The tool executes in Eve's worker process; its marker proves entry or abort observation.
  while (!existsSync(join(".eve", "fixture-tool", sessionId, marker))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- bounded observation of a marker written by the runtime worker.
    await setTimeout(10, undefined, { signal: deadline });
  }
}

/** The task a `run_browser` call reached, from its `call.started` fact. */
function browserTaskId(turn: EveEvalTurn) {
  const call = turn.requireToolCall("run_browser", { status: "completed" });
  const started = turn.events
    .flatMap((event) => (event.type === "call.started" ? [event] : []))
    .find((event) => event.data.callId === call.callId);
  if (!started?.data.taskId) {
    throw new Error("run_browser did not run as a resumable task.");
  }
  return started.data.taskId;
}

/** The worker session the task opened (`child.opened`) or sent to again (`child.sent`). */
function workerSessionId(events: readonly SessionStreamEvent[]) {
  const opened = events
    .flatMap((event) => (event.type === "child.opened" ? [event] : []))
    .find((event) => event.data.name === "browser-agent");
  const sent = events.find((event) => event.type === "child.sent");
  const sentSessionId =
    sent?.type === "child.sent" ? sent.data.sessionId : undefined;
  const sessionId = opened?.data.sessionId ?? sentSessionId;
  if (!sessionId) throw new Error("No browser worker session was recorded.");
  return sessionId;
}

function checkCompletion(t: EveEvalContext, turn: EveEvalTurn) {
  const call = turn.requireToolCall("run_browser", { status: "completed" });
  t.check(
    taskCompletionOutputSchema.parse(call.output),
    equals(verifiedCompletion)
  );
}

function checkTaskCancelled(t: EveEvalContext, turn: EveEvalTurn) {
  const requested = turn.events
    .flatMap((event) => (event.type === "call.requested" ? [event] : []))
    .find((event) => event.data.capability.name === "eve__task_cancel");
  const settled = turn.events
    .flatMap((event) => (event.type === "call.settled" ? [event] : []))
    .find((event) => event.data.callId === requested?.data.callId);
  t.check(settled?.data.outcome, equals("completed"));
}

export default [
  defineEval({
    description:
      "A follow-up before the first answer interrupts generation and combines both requests",
    async test(t) {
      const session = await t.session();
      const pending = await session.start("Summarize the Korean market");
      const first = await pending.waitForEvent("turn.started");
      await pending.waitForEvent("model.started");
      const followUp = "Add the US market";
      const combined = await session.send(followUp, { turnPolicy: undefined });
      combined.expectOk();
      const original = await pending.result();
      t.check(original.reply, equals("Korea and US in one answer."));
      t.check(combined.reply, equals("Korea and US in one answer."));
      const followedTurns = combined.events.flatMap((event) =>
        event.type === "delivery.consumed" &&
        event.data.parts.some(
          (part) => part.kind === "text" && part.text === followUp
        )
          ? [event.data.turnId]
          : []
      );
      t.check(followedTurns, equals([first.data.turnId]));
    },
  }),
  ...(
    [
      ["Solo chart", 1, 1],
      ["Parallel charts", 2, 2],
    ] as const
  ).map(([request, expectedTools, expectedRuns]) =>
    defineEval({
      description: `Runs ${request} with the single-call completion policy`,
      async test(t) {
        const session = await t.session();
        const result = await session.send(request);
        result.expectOk();
        t.check(
          result.events.filter(
            (e) =>
              e.type === "call.requested" &&
              e.data.capability.name === "chart_receipt_fixture"
          ).length,
          equals(expectedTools)
        );
        t.check(
          result.events.filter((e) => e.type === "model.requested").length,
          equals(expectedRuns)
        );
      },
    })
  ),
  defineEval({
    description:
      "Completes background browser work and resumes the same structured worker",
    async test(t) {
      const first = await t.send("Start");
      first.expectOk();
      const taskId = browserTaskId(first);
      const worker = workerSessionId(first.events);
      checkCompletion(t, first);

      const resumed = await first.session.send(`Resume:${taskId}`);
      resumed.expectOk();
      t.check(browserTaskId(resumed), equals(taskId));
      t.check(workerSessionId(resumed.events), equals(worker));
      checkCompletion(t, resumed);
    },
  }),
  defineEval({
    description:
      "Delivers text-only browser JSON in the original structured worker turn",
    async test(t) {
      const turn = await t.send("Start with final JSON");
      turn.expectOk();
      const call = turn.requireToolCall("run_browser", { status: "completed" });
      t.check(
        taskCompletionOutputSchema.parse(call.output),
        equals({
          status: "success",
          message: "Verified text completion",
          images: [],
        })
      );
      const opened = turn.events.find(
        (event) =>
          event.type === "child.opened" && event.data.name === "browser-agent"
      );
      if (opened?.type !== "child.opened")
        throw new Error("Missing browser worker session.");
      const events = turn.session
        .agent(opened)
        .stream({ follow: false, signal: t.abortSignal });
      let modelCalls = 0;
      for await (const event of events) {
        if (event.type === "model.requested") modelCalls++;
      }
      t.check(modelCalls, equals(1));
    },
  }),
  defineEval({
    description:
      "Requires only the native reply call when recovering malformed browser output",
    async test(t) {
      const turn = await t.send("Start recovery");
      turn.expectOk();
      const call = turn.requireToolCall("run_browser", { status: "completed" });
      t.check(
        taskCompletionOutputSchema.parse(call.output),
        equals({
          status: "failure",
          message: "Insufficient fixture evidence",
          images: [],
        })
      );
    },
  }),
  defineEval({
    description: "Cancels admitted browser work while a child tool is running",
    async test(t) {
      const session = await t.session();
      const live = await session.start("Wait");
      const first = await live.waitForEvent("turn.started");
      const task = await live.waitForEvent("task.started", {
        data: { name: "run_browser" },
      });
      const opened = await live.waitForEvent("child.opened", {
        data: { name: "browser-agent" },
      });
      const worker = session.agent(opened);
      let toolStarted = false;
      for await (const event of worker.stream({ signal: t.abortSignal })) {
        if (
          event.type === "call.requested" &&
          event.data.capability.name === "wait_for_cancellation"
        ) {
          toolStarted = true;
          break;
        }
      }
      t.check(toolStarted, equals(true));
      await waitForToolMarker(opened.data.sessionId, "started", t.abortSignal);

      // The turn holds for the working task, so this steers it into eve__task_cancel.
      const correction = `Cancel:${task.data.taskId}`;
      // Override the eval driver's queue default to exercise the channel default.
      const cancelled = await session.send(correction, {
        turnPolicy: undefined,
      });
      cancelled.expectOk();
      const consumed = cancelled.events.flatMap((event) =>
        event.type === "delivery.consumed" &&
        event.data.parts.some(
          (part) => part.kind === "text" && part.text === correction
        )
          ? [event.data.turnId]
          : []
      );
      t.check(consumed, equals([first.data.turnId]));
      await live.result();
      checkTaskCancelled(t, cancelled);

      let workerCancelled = false;
      for await (const event of worker.stream({ signal: t.abortSignal })) {
        if (event.type === "content.completed" && event.data.kind === "result")
          throw new Error("Cancelled worker produced a successful result.");
        if (event.type === "turn.settled") {
          workerCancelled = event.data.outcome === "cancelled";
          break;
        }
      }
      t.check(workerCancelled, equals(true));
      await waitForToolMarker(opened.data.sessionId, "aborted", t.abortSignal);

      // A cancelled serve task returns to receive(), so the same worker resumes.
      const resumed = await session.send(`Resume:${task.data.taskId}`);
      resumed.expectOk();
      t.check(browserTaskId(resumed), equals(task.data.taskId));
      t.check(workerSessionId(resumed.events), equals(opened.data.sessionId));
      checkCompletion(t, resumed);
    },
  }),
];
