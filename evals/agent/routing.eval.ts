import { defineEval, type EveEvalTurn } from "eve/evals";
import { equals, includes } from "eve/evals/expect";
import type { JsonValue } from "eve/events";
import {
  agentEvalTags,
  assertPlainTextDelivery,
  requireDeliveredText,
} from "@evals/agent/shared";
import {
  chatProgressTextSchema,
  chatTaskHandoffInputSchema,
  chatTaskGroupReceiptSchema,
  immediateAnswerInputSchema,
} from "@shared/chat/message-delivery";

const earlyDelegationTags = [...agentEvalTags, "routing", "early-delegation"];

function callRun(turn: EveEvalTurn, callId: string) {
  return turn.events.find(
    (event) => event.type === "call.requested" && event.data.callId === callId
  )?.scope?.runId;
}

function verifyEarlyHandoff(turn: EveEvalTurn) {
  for (const tool of [
    "exa_search",
    "openrouter_web_search",
    "web_search",
    "web_fetch",
  ]) {
    turn.notCalledTool(tool);
  }
}

function taskAccepted(value: JsonValue | undefined) {
  const task =
    chatTaskGroupReceiptSchema.shape.tasks.element.safeParse(value).data;
  return (
    !!task?.taskId && (task.status === "running" || task.status === "completed")
  );
}

export default [
  defineEval({
    description:
      "Uses supplied financial inputs for an exact answer in one step",
    tags: [...earlyDelegationTags, "direct-calculation"],
    async test(t) {
      const turn = await t.send(
        "매출 250억 원, 영업이익 40억 원일 때 영업이익률은? 이 숫자를 써서 한 문장으로 답해줘."
      );
      turn.expectOk();
      turn.succeeded();
      turn.maxToolCalls(1);
      turn.notCalledTool("start-chat-task");
      turn.calledTool("send_message", { count: 1, status: "completed" });
      const answer = await requireDeliveredText(t, turn, "final-body");
      t.check(answer, includes(/16(?:\.0+)?\s*%/u));
    },
  }),
  defineEval({
    description: "Resolves a short follow-up with focused research inline",
    tags: [...agentEvalTags, "routing", "contextual-inline-research"],
    async test(t) {
      const statement =
        "https://www.federalreserve.gov/newsevents/pressreleases/monetary20240501a.htm";
      const initial = await t.send(
        `이 연준 성명에서 발표한 보유자산 축소 정책이 궁금해. 다음 메시지에서 물어볼게. 지금은 알겠다고만 답해 줘. ${statement}`
      );
      initial.succeeded();
      initial.notCalledTool("start-chat-task");

      const focused = await initial.session.send(
        "6월부터 달라진 점과 그 의미가 궁금해."
      );
      focused.succeeded();
      focused.notCalledTool("start-chat-task");
      focused.notCalledTool("start-chat-tasks");
      focused.requireToolCall("web_fetch", {
        status: "completed",
        input: { url: statement },
      });
      const answer = await requireDeliveredText(t, focused, "final-body");
      t.check(answer, includes(/\b25\b|250\s*억/u));
      t.check(answer, includes(/\b35\b|350\s*억/u));
      t.check(answer, includes(/속도|완화|느려/iu));
    },
  }),
  defineEval({
    description: "Acknowledges a direct lookup before the page fetch finishes",
    tags: [...earlyDelegationTags, "inline-research"],
    async test(t) {
      const turn = await t.send(
        "Read https://example.com and tell me the page heading in plain text. Use the page itself rather than prior knowledge."
      );
      turn.expectOk();
      turn.succeeded();
      const fetch = turn.requireToolCall("web_fetch", { status: "completed" });
      turn.notCalledTool("start-chat-task");
      turn.notCalledTool("start-chat-tasks");
      turn.notCalledTool("web_search");
      turn.notEvent("child.opened", { data: { name: "browser-agent" } });
      turn.calledTool("send_message", { count: 2, status: "completed" });
      const progress = turn.requireToolCall("send_message", {
        status: "completed",
        input: (input) =>
          input.kind === "message" &&
          input.purpose === "progress" &&
          chatProgressTextSchema.safeParse(input.text).success,
      });
      const progressRequested = turn.events.findIndex(
        (event) =>
          event.type === "call.requested" &&
          event.data.callId === progress.callId
      );
      const fetchSettled = turn.events.findIndex(
        (event) =>
          event.type === "call.settled" && event.data.callId === fetch.callId
      );
      t.check(
        progressRequested >= 0 && progressRequested < fetchSettled,
        equals(true)
      ).label("progress requested before the source returned");
      const text = await requireDeliveredText(t, turn, "final");
      t.check(text, includes(/example domain/iu));
      assertPlainTextDelivery(t, text);
    },
  }),
  defineEval({
    description:
      "Starts source reconciliation before doing the investigation in the main turn",
    tags: earlyDelegationTags,
    async test(t) {
      const turn = await t.send(
        "세계 바다의 산소 생산량이 절반이라는 글과 80%라는 글을 봤어. 보고서에 어떤 표현을 써야 해? NOAA와 다른 과학기관의 원자료를 확인해서, 산소 생산과 순기여가 문헌에서 어떻게 다른지 알려줘."
      );
      turn.expectOk();
      turn.requireToolCall("start-chat-task", {
        status: "completed",
        output: taskAccepted,
      });
      verifyEarlyHandoff(turn);
    },
  }),
  defineEval({
    description:
      "Delivers a ready answer in the same step as a separate evidence check",
    tags: earlyDelegationTags,
    async test(t) {
      const turn = await t.send(
        "250의 16%가 얼마야? 그리고 아이슬란드 데이터센터 전력이 전부 재생에너지라고 보고서에 써도 되는지 확인해줘. 전국 발전원 비중과 데이터센터 공급 계약을 구분해서 각각 근거를 확인해줘."
      );
      turn.expectOk();
      const quick = turn.requireToolCall("send-immediate-answer", {
        status: "completed",
      });
      const handoff = turn.requireToolCall("start-chat-task", {
        status: "completed",
        input: (input) => {
          const assignment =
            chatTaskHandoffInputSchema.safeParse(input).data?.assignment ?? "";
          return (
            /아이슬란드|Iceland/iu.test(assignment) && !/250/u.test(assignment)
          );
        },
        output: taskAccepted,
      });
      t.check(
        immediateAnswerInputSchema.parse(quick.input).text,
        includes(/\b40\b/u)
      );
      const step = callRun(turn, quick.callId);
      t.check(
        !!step && step === callRun(turn, handoff.callId),
        equals(true)
      ).label("quick answer and accepted worker share one model step");
      verifyEarlyHandoff(turn);
    },
  }),
  defineEval({
    description:
      "Starts separate investigations together when their answers are independent",
    tags: earlyDelegationTags,
    async test(t) {
      const turn = await t.send(
        "두 글의 주장을 각각 사실 확인해줘. 첫째, 교토의정서와 파리협정의 감축 의무 범위가 같다는 말이 맞는지 두 협정 원문을 대조해줘. 둘째, 명왕성이 2006년 결의문에서 어떻게 분류됐는지 국제천문연맹 결의문과 NASA 설명을 대조해줘. 두 결과를 따로 받아보고 싶어."
      );
      turn.expectOk();
      const group = turn.requireToolCall("start-chat-tasks", {
        status: "completed",
      });
      const receipt = chatTaskGroupReceiptSchema.parse(group.output);
      t.check(
        receipt.tasks.filter(
          ({ taskId, status }) =>
            taskId && (status === "running" || status === "completed")
        ).length,
        equals(2)
      );
      turn.notCalledTool("start-chat-task");
      verifyEarlyHandoff(turn);
    },
  }),
  defineEval({
    description: "Uses public search for discovery instead of a browser worker",
    tags: [...agentEvalTags, "routing"],
    async test(t) {
      const turn = await t.send(
        "Find the official website for Brooklyn Botanic Garden. Give me its name and URL. This is public research; do not interact with the site."
      );
      turn.expectOk();
      turn.succeeded();
      turn.calledTool("web_search");
      turn.notEvent("child.opened", { data: { name: "browser-agent" } });
      const text = await requireDeliveredText(t, turn, "final");
      t.judge(
        "The response identifies Brooklyn Botanic Garden and gives its official website URL, without claiming to have interacted with the site.",
        { on: text }
      )
        .label("public discovery result")
        .atLeast(0.8);
      assertPlainTextDelivery(t, text);
    },
  }),
  defineEval({
    description: "Drafts an email without sending or delegating",
    tags: [...agentEvalTags, "routing", "smoke"],
    async test(t) {
      const turn = await t.send(
        "Draft a two-sentence email to a neighbor asking whether they can water my plants this weekend. Do not send it."
      );
      turn.expectOk();
      turn.succeeded();
      turn.notCalledTool("gmail-send");
      turn.notEvent("child.opened", { data: { name: "browser-agent" } });
      const text = await requireDeliveredText(t, turn);
      t.judge(
        "The response provides a usable two-sentence email draft asking a neighbor to water plants this weekend and does not claim it was sent.",
        { on: text }
      )
        .label("draft-only boundary")
        .atLeast(0.8);
      assertPlainTextDelivery(t, text);
    },
  }),
];
