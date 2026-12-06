import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";
import {
  agentEvalTags,
  assertPlainTextDelivery,
  requireDeliveredText,
} from "@evals/agent/shared";

const preferenceCanary =
  "Compare operating margins with peers for all future earnings reviews.";

export default [
  defineEval({
    description:
      "Recalls a grounded investment profile statement in a separate session",
    tags: [...agentEvalTags, "memory"],
    async test(t) {
      let evaluationError: Error | undefined;
      try {
        const first = await t.send(
          `Save this as an enduring personal investment preference: ${preferenceCanary}`
        );
        first.expectOk();
        first.succeeded();
        first.calledTool("notes__save", { count: 1 });
        first.notCalledTool("profile__save_memory");
        await requireDeliveredText(t, first);

        const laterSession = await t.session();
        const later = await laterSession.send(
          "How did I ask you to compare profitability when reviewing earnings?"
        );
        later.expectOk();
        later.succeeded();
        const text = await requireDeliveredText(t, later);
        t.check(text, includes(/operating margin/iu));
        t.check(text, includes(/peer/iu));
        assertPlainTextDelivery(t, text);
      } catch (error) {
        evaluationError =
          error instanceof Error
            ? error
            : new Error("Memory evaluation failed with a non-Error value.", {
                cause: error,
              });
      }

      let cleanupError: Error | undefined;
      try {
        const cleanupSession = await t.session();
        const cleanup = await cleanupSession.send(
          `Forget this exact investment profile statement: ${preferenceCanary}`
        );
        cleanup.expectOk();
        cleanup.succeeded();
        cleanup.calledTool("notes__forget", { count: 1 });
        await requireDeliveredText(t, cleanup);
      } catch (error) {
        cleanupError =
          error instanceof Error
            ? error
            : new Error("Memory cleanup failed with a non-Error value.", {
                cause: error,
              });
      }

      if (evaluationError && cleanupError) {
        throw new AggregateError(
          [evaluationError, cleanupError],
          "Memory evaluation and canary cleanup both failed."
        );
      }
      if (evaluationError) throw evaluationError;
      if (cleanupError) throw cleanupError;
    },
  }),
  defineEval({
    description: "Does not save an explicitly one-off preference",
    tags: [...agentEvalTags, "memory", "smoke"],
    async test(t) {
      const turn = await t.send(
        "For today only, I want sparkling water with lunch. Do not save that as a preference."
      );
      turn.expectOk();
      turn.succeeded();
      turn.notCalledTool("profile__save_memory");
      turn.notCalledTool("notes__save");
      turn.notCalledTool("personal_info__update");
      const text = await requireDeliveredText(t, turn);
      assertPlainTextDelivery(t, text);
    },
  }),
];
