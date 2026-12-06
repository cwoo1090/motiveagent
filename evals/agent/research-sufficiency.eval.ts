import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";
import { agentEvalTags, requireDeliveredText } from "@evals/agent/shared";

const statement =
  "https://www.federalreserve.gov/newsevents/pressreleases/monetary20240501a.htm";
const treasuryEvidence =
  "The FOMC's May 1, 2024 statement says the monthly Treasury redemption cap would fall from $60 billion to $25 billion beginning in June.";
const agencyEvidence =
  "The monthly cap for agency debt and agency mortgage-backed securities would stay at $35 billion.";
const question =
  "What monthly runoff caps would apply from June, and which cap was reduced?";

export default [
  {
    description: "Answers directly when both caps are documented",
    complete: true,
  },
  {
    description: "Checks the missing agency cap before answering",
    complete: false,
  },
].map(({ description, complete }) =>
  defineEval({
    description,
    tags: [...agentEvalTags, "research-evidence", "research-sufficiency"],
    async test(t) {
      const turn = await t.send(
        [treasuryEvidence, complete && agencyEvidence, statement, question]
          .filter(Boolean)
          .join("\n\n")
      );
      turn.expectOk();
      turn.succeeded();
      if (complete) {
        turn.maxToolCalls(1);
      } else {
        turn.calledTool("web_fetch", { count: 1 });
        const fetch = turn.requireToolCall("web_fetch", {
          input: { url: statement, focus: /agency|mortgage|MBS/iu },
          status: "completed",
        });
        const final = turn.requireToolCall("send_message", {
          input: { purpose: "final" },
          status: "completed",
        });
        turn.eventOrder([
          { type: "call.settled", data: { callId: fetch.callId } },
          { type: "call.requested", data: { callId: final.callId } },
        ]);
        for (const tool of [
          "web_search",
          "openrouter_web_search",
          "exa_search",
        ]) {
          turn.notCalledTool(tool);
        }
      }
      const answer = await requireDeliveredText(t, turn, "final-body");
      t.check(answer, includes("25"));
      t.check(answer, includes("35"));
      t.judge(
        "The answer assigns the June monthly caps correctly: $25 billion for Treasury securities, $35 billion combined for agency debt and agency MBS. It makes clear that only the Treasury cap was reduced.",
        { on: answer }
      ).gate(0.8);
    },
  })
);
