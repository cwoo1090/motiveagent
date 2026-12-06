import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";
import { sentMessages } from "@shared/chat/deliveries";
import { sendMessageOutputSchema } from "@shared/chat/message-delivery";
import { createChatTask } from "@db/services/chat-tasks";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { agentEvalTags } from "./shared";

const tags = [...agentEvalTags, "overlapping-messages"];
const opening =
  "아폴로 11호가 달에 착륙한 날짜와 장소를 NASA 자료에서 직접 검색해서 짧게 알려줘. 검색을 시작할 때 무엇을 확인할지 한 문장으로 먼저 알려줘.";

const cases = [
  {
    description:
      "Acknowledges a substantial addition while reusing the original lookup",
    followUp: "아폴로 12호도 같은 항목으로 같이 봐줘.",
    acknowledgement: /12/u,
    answer: [/아폴로\s*11|Apollo\s*11/iu, /아폴로\s*12|Apollo\s*12/iu],
  },
  {
    description:
      "Answers a separate quick question without a second progress update",
    followUp: "그리고 완전히 별개로 7 곱하기 8은 얼마야? 기존 조사도 계속해줘.",
    answer: [/56/u, /아폴로\s*11|Apollo\s*11/iu],
  },
  {
    description: "Drops a superseded answer when the user replaces the request",
    followUp: "아폴로 조사는 취소하고, 9 곱하기 8의 답만 숫자로 말해줘.",
    answer: [/^72$/u],
  },
];

export default [
  ...cases.map((example) =>
    defineEval({
      description: example.description,
      tags,
      async test(t) {
        const setup = await t.send("1 더하기 1은? 숫자만.");
        setup.expectOk();
        const { session } = setup;
        const first = await session.start(opening);
        const {
          data: { turnId },
        } = await first.waitForEvent("turn.started");
        await first.waitForToolCall("send_message", {
          status: "completed",
          output(value) {
            return (
              sendMessageOutputSchema.safeParse(value).data?.purpose ===
              "progress"
            );
          },
        });
        const followUp = await session.send(example.followUp, {
          turnPolicy: undefined,
        });
        followUp.expectOk();
        const combined = await first.result();
        combined.expectOk();
        const input = combined.events.find(
          (event) =>
            event.type === "delivery.consumed" &&
            event.data.parts.some(
              (part) => part.kind === "text" && part.text === example.followUp
            )
        );
        if (input?.type !== "delivery.consumed")
          throw new Error("Follow-up did not join the open turn.");
        t.check(input.data.turnId, equals(turnId));
        const messages =
          sentMessages(combined.view, turnId).get(`${turnId}:assistant`) ?? [];
        const text = (purpose: "progress" | "final") =>
          messages
            .filter((message) => message.purpose === purpose)
            .flatMap((message) =>
              message.parts.flatMap((part) =>
                part.type === "text" ? [part.text] : []
              )
            );
        const progress = text("progress");
        t.check(progress.length, equals(example.acknowledgement ? 2 : 1));
        if (example.acknowledgement)
          t.check(progress[1] ?? "", includes(example.acknowledgement));
        const answer = text("final").join("\n");
        for (const expected of example.answer)
          t.check(answer, includes(expected));
      },
    })
  ),
  defineEval({
    description:
      "Asks which investigation to revise when a correction has two plausible targets",
    tags,
    async test(t) {
      const setup = await t.send("1 더하기 1은? 숫자만.");
      setup.expectOk();
      const owner = accessScopeForUser("better-auth:browser-benchmark");
      await Promise.all(
        ["A", "B"].map((company) =>
          createChatTask(owner, {
            chatSessionId: setup.sessionId,
            originMessageId: `fixture:${company}:user`,
            title: `가상 업체 ${company}의 실적 조사`,
            originText: `가상 업체 ${company}의 올해 실적을 조사해줘.`,
            revision: 0,
          })
        )
      );
      const turn = await setup.session.send("그 조사에는 작년도 추가해줘.");
      turn.expectOk();
      turn.notCalledTool("update-chat-task");
      turn.notCalledTool("cancel-chat-task");
      turn.notCalledTool("start-chat-task");
      const final = turn.requireToolCall("send_message", {
        status: "completed",
        output: (value) =>
          sendMessageOutputSchema.safeParse(value).data?.purpose === "final",
      });
      const message = sendMessageOutputSchema.parse(final.output);
      t.check(
        message.kind === "message"
          ? (message.text ?? message.bubbles?.join("\n") ?? "")
          : "",
        includes(/어느|어떤|어디|둘 다|둘 중|[?]/u)
      );
    },
  }),
];
