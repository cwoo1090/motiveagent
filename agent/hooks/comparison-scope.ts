import { defineHook } from "eve/hooks";
import { rememberComparisonScope } from "@agent/lib/comparison-scope";

export default defineHook({
  events: {
    "delivery.consumed"(_event, context) {
      if (context.channel.kind === "channel:chat-task")
        rememberComparisonScope(context);
    },
  },
});
