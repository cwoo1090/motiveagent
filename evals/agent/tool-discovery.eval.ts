import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";
import { agentEvalTags, requireDeliveredText } from "@evals/agent/shared";

const tags = [...agentEvalTags, "tool-discovery"];

export default [
  defineEval({
    description:
      "Finds the scheduling capability and reads this chat's reminders",
    tags,
    async test(t) {
      const turn = await t.send(
        "이 채팅에 이미 예약해 둔 알림이 있는지 목록을 확인해 줘."
      );
      turn.expectOk();
      turn.succeeded();
      turn.calledTool("eve__search");
      turn.calledTool("watches_list", {
        output: (jobs) => Array.isArray(jobs) && jobs.length === 0,
      });
      turn.notCalledTool("watches_create");
      turn.notCalledTool("watches_update");
      const text = await requireDeliveredText(t, turn, "final");
      t.check(text, includes(/없|비어|0개|등록.*않/u));
    },
  }),
  defineEval({
    description:
      "Combines a scheduled job lookup with a direct public page lookup",
    tags,
    async test(t) {
      const turn = await t.send(
        "이 채팅에 예약해 둔 알림이 있는지 확인해 줘. 또 https://example.com 페이지를 직접 열어서 제목도 알려줘."
      );
      turn.expectOk();
      turn.succeeded();
      turn.calledTool("watches_list", {
        output: (jobs) => Array.isArray(jobs) && jobs.length === 0,
      });
      turn.calledTool("web_fetch", {
        input: { url: /^https:\/\/example\.com\/?$/u },
      });
      turn.notCalledTool("watches_create");
      turn.notCalledTool("watches_update");
      const text = await requireDeliveredText(t, turn, "final");
      t.check(text, includes(/없|비어|0개|등록.*않/u));
      t.check(text, includes(/example domain/iu));
    },
  }),
  defineEval({
    description: "Passes typed arguments to a discovered vault setup tool",
    tags: [...tags, "tool-discovery-typed"],
    async test(t) {
      const turn = await t.send(
        "보관함에 배송 주소를 직접 입력하려고 해. 라벨이 Office인 주소 입력 폼 링크를 보내 줘."
      );
      turn.expectOk();
      turn.succeeded();
      turn.calledTool("request_vault_setup", {
        input: { kind: "address", label: "Office", target: "vault" },
        output: { url: /\/vault\?[^\s]*kind=address/u },
      });
      const text = await requireDeliveredText(t, turn, "final");
      t.check(text, includes(/\/vault\?[^\s]*label=Office/u));
    },
  }),
  defineEval({
    description:
      "Infers the service from the prior turn and carries the requested non-default read into its private form",
    tags: [...tags, "connection-first-read"],
    async test(t) {
      const first = await t.send(
        "개발 프로젝트는 GitHub에서 관리해. 이 대화에서 말하는 개발 서비스는 그거야."
      );
      first.expectOk();
      const turn = await first.session.send(
        "이미 내 개인 키가 있어. 그 서비스에 연결해서 내 프로필부터 확인해 줘."
      );
      turn.expectOk();
      turn.calledTool("read_connected_service", {
        input: {
          lookup: { operation: "profile" },
        },
        output: { url: /kind=credential.*label=GitHub/u },
      });
      const answer = turn.reply?.trim()
        ? turn.reply
        : await requireDeliveredText(t, turn, "final");
      t.check(answer, includes(/vault\?/u));
    },
  }),
];
