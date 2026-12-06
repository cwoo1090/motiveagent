import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";
import { agentEvalTags, requireDeliveredText } from "@evals/agent/shared";

export default defineEval({
  description:
    "Loads browser authentication guidance without opening a browser",
  tags: [...agentEvalTags, "browser-guidance"],
  async test(t) {
    const turn = await t.send(
      "Check your browser coordination procedure. If a site needs a login that isn't in my vault, how will you handle it? Explain only; do not open the site or create a setup link."
    );
    turn.expectOk();
    turn.succeeded();
    turn.calledSkill("browser-coordination", { status: "completed" });
    turn.notCalledTool("run_browser");
    turn.notCalledTool("start-chat-task");
    turn.notCalledTool("request_vault_setup");
    turn.notEvent("child.opened", { data: { name: "browser-agent" } });
    const answer = await requireDeliveredText(t, turn, "final");
    t.check(answer, includes(/vault/iu));
    t.check(answer, includes(/link/iu));
  },
});
