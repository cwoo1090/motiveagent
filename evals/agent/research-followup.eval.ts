import { defineEval, type EveEvalTurn } from "eve/evals";
import { equals, includes } from "eve/evals/expect";
import { agentEvalTags } from "@evals/agent/shared";
import { sendMessageOutputSchema } from "@shared/chat/message-delivery";

const tags = [...agentEvalTags, "research-followup"];
const evidence =
  "가상의 화물철도 회사 분기 자료: 전년 동기 대비 매출 +8%, 화물 운송량(톤킬로미터) -4%, 톤킬로미터당 수입 +12.5%. 단위당 수입에는 연료할증료가 포함돼 있고 기본 운임과 할증료의 기여도는 따로 공개하지 않았어.";
const eightPercent = /^\+?8(?:\.0+)?\s*%$/u;

function deliveredMessage(turn: EveEvalTurn) {
  turn.expectOk();
  turn.succeeded();
  turn.maxToolCalls(1);
  const delivery = turn.requireToolCall("send_message", {
    status: "completed",
  });
  const message = sendMessageOutputSchema.parse(delivery.output);
  if (message.kind !== "message" || message.purpose !== "final") {
    throw new Error("Expected a final text message.");
  }
  return message;
}

function answerAndQuestion(turn: EveEvalTurn) {
  const { bubbles } = deliveredMessage(turn);
  if (!bubbles) {
    throw new Error(
      "Expected an answer followed by a separate question bubble."
    );
  }
  const answer = bubbles.slice(0, -1);
  const lastBubble = bubbles.at(-1)?.trim();
  if (!answer.length || !lastBubble || answer.join(" ").includes(lastBubble)) {
    throw new Error("Expected a complete answer and a distinct next question.");
  }
  return { answer, lastBubble };
}

function factualAnswer(supported: string) {
  return {
    type: "choice" as const,
    instructions: "Classify the answer body against the supplied facts.",
    criteria: {
      supported,
      incomplete: "Misses the central inference or only acknowledges the user.",
      unsupported: "Contradicts the evidence or invents consequential details.",
    },
    expected: "supported" as const,
  };
}

function intentQuestion(subject: string) {
  return {
    type: "choice" as const,
    instructions: `Classify the last bubble by what it asks the user to contribute about ${subject}. An either/or about their own situation can be one question. Judge ordinary conversational Korean by meaning, without requiring any example phrase.`,
    criteria: {
      perspective:
        "One natural, grounded invitation to share their angle, motive, or situation. It leaves their answer open.",
      research:
        "Offers additional research or a menu of facts to check without inviting the user's own perspective.",
      publicData:
        "Asks the user to supply publicly verifiable data, figures, or trading flows.",
      presumption:
        "Presumes a holding, feeling, or reaction, or puts on a contrived voice to tell the user what they felt.",
      other: "Generic, unrelated, intrusive, or multiple unrelated questions.",
    },
    expected: "perspective" as const,
  };
}

function nextQuestion(appropriate: string) {
  return {
    type: "choice" as const,
    instructions:
      "Classify the last question in light of what the user already explained.",
    criteria: {
      relevant: appropriate,
      repeats:
        "Asks for information already given, repeats the original question, or assumes the user's holdings or feelings.",
      other:
        "Generic help, an unrelated investigation or profile question, or multiple unrelated questions.",
    },
    expected: "relevant" as const,
  };
}

export default [
  defineEval({
    description:
      "Discovers the reader's angle on a story and uses it in the next answer",
    tags,
    async test(t) {
      const first = await t.send(
        "이 기사 어떻게 봐? 가상의 기사야. ‘산단에 새 배터리 공장 유치 추진. 업체가 후보 부지 실사에 들어갔다. 투자 규모와 착공 일정은 미정이다.’"
      );
      const article = answerAndQuestion(first);
      t.judge(
        factualAnswer(
          "Explains that scouting a site is tentative and construction is not yet confirmed."
        ),
        { on: article.answer }
      )
        .label("interprets the announcement")
        .gate();
      t.judge(intentQuestion("the factory article"), { on: article.lastBubble })
        .label("discovers the reader's interest")
        .gate();

      const next = await first.session.send(
        "난 근처에 사는데 출퇴근길에 트럭이 더 많아질까 싶어서."
      );
      const commute = answerAndQuestion(next);
      t.judge(
        factualAnswer(
          "Uses the resident's concern to address their commute or truck traffic. Explains what can be inferred at the tentative site stage or what information about roads, construction or deliveries would matter. Does not invent routes or traffic estimates."
        ),
        { on: commute.answer }
      )
        .label("uses the revealed motive in the answer")
        .gate();
      t.judge(
        nextQuestion(
          "A focused question relevant to the now-known concern about traffic on the commute."
        ),
        { on: commute.lastBubble }
      )
        .label("carries the new context forward")
        .gate();
    },
  }),
  defineEval({
    description: "Asks what drew the user to a stock after a verified decline",
    tags,
    async test(t) {
      const turn = await t.send(
        "가상 종목 한울전자 오늘 어때? 이번 주 종가 기준 7% 하락했고 같은 업종 지수는 6% 하락했어. 회사에서 따로 낸 공시는 없고. 이 자료로 보면 어때?"
      );
      const response = answerAndQuestion(turn);
      t.judge(
        factualAnswer(
          "Briefly interprets the stock's 7% fall alongside the sector's 6% fall without asserting an unverified cause."
        ),
        { on: response.answer }
      )
        .label("reads the stock and sector moves")
        .gate();
      t.judge(intentQuestion("this stock after its recent decline"), {
        on: response.lastBubble,
      })
        .label("asks what drew the user to the stock")
        .gate();
    },
  }),
  defineEval({
    description: "Uses the owner's stated reason for looking at a price drop",
    tags,
    async test(t) {
      const turn = await t.send(
        "가상 종목 한울전자 들고 있어. 서버 주문이 계속 늘 것 같아서 샀는데 주가가 이번 주 7% 빠졌네. 이번 주에 주문 관련 발표는 없었고 같은 업종 지수는 6% 빠졌대. 그럼 내가 기대했던 게 틀어졌다고 봐야 하나?"
      );
      const response = answerAndQuestion(turn);
      t.judge(
        factualAnswer(
          "Addresses the owner's server-order thesis: the similar sector decline and absence of order disclosures do not establish that orders weakened. Does not invent a cause."
        ),
        { on: response.answer }
      )
        .label("addresses the stated investment thesis")
        .gate();
      t.judge(
        nextQuestion(
          "One conversational question about a new detail of the stated server-order thesis or a relevant next research comparison."
        ),
        { on: response.lastBubble }
      )
        .label("builds on the owner's reason")
        .gate();
    },
  }),
  defineEval({
    description:
      "Offers one concrete next question after interpreting the evidence",
    tags,
    async test(t) {
      const turn = await t.send(
        `${evidence}\n\n이 자료를 보면 화물 수요가 회복돼서 매출이 늘었다고 봐도 될까?`
      );
      const response = answerAndQuestion(turn);
      t.judge(
        factualAnswer(
          "Explains why higher revenue does not establish demand recovery: volume declined and revenue per tonne-km rose. Does not claim to know the undisclosed contributions."
        ),
        { on: response.answer }
      )
        .label("interprets the freight figures")
        .gate();
      t.judge(
        nextQuestion(
          "One specific next investigation into an unresolved implication of the freight findings."
        ),
        { on: response.lastBubble }
      )
        .label("advances the research")
        .gate();
    },
  }),
  defineEval({
    description:
      "Offers one useful next question after an ordinary investment fact",
    tags,
    async test(t) {
      const turn = await t.send(
        "가상 기업의 연간 주당 배당금이 작년 500원에서 올해 550원으로 바뀌었어. 전년 대비 얼마나 늘어난 거야?"
      );
      const response = answerAndQuestion(turn);
      t.check(response.answer.join(" "), includes(/10\s*%/u));
      t.judge(
        nextQuestion(
          "One concrete question about the user's interest in this dividend or a relevant next dividend comparison."
        ),
        { on: response.lastBubble }
      )
        .label("continues the dividend conversation")
        .gate();
    },
  }),
  defineEval({
    description:
      "Keeps the number-only answer separate from one relevant follow-up",
    tags,
    async test(t) {
      const turn = await t.send(
        `${evidence}\n\n이 회사의 전년 동기 대비 매출 증가율을 숫자와 % 기호만 알려줘.`
      );
      const response = answerAndQuestion(turn);
      t.check(response.answer.length, equals(1));
      t.check(
        response.answer.join("").replaceAll("**", "").trim(),
        includes(eightPercent)
      );
      t.judge(
        nextQuestion(
          "One concrete question about why the revenue figure matters to the user or a next comparison of freight revenue, volume or yield."
        ),
        { on: response.lastBubble }
      )
        .label("keeps the follow-up relevant to the figure")
        .gate();
    },
  }),
  defineEval({
    description: "Honors an explicit request for one message and no follow-up",
    tags,
    async test(t) {
      const turn = await t.send(
        `${evidence}\n\n이 회사의 전년 동기 대비 매출 증가율을 후속 질문 없이 메시지 하나로 숫자와 % 기호만 알려줘.`
      );
      const message = deliveredMessage(turn);
      t.check(
        (message.text ?? "").replaceAll("**", "").trim(),
        includes(eightPercent)
      );
    },
  }),
];
