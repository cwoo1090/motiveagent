import { isMotiveChatChannel } from "@shared/chat/channel";
import { defineDynamic, defineInstructions } from "eve/instructions";
import { hasWebChatResearch } from "@agent/lib/has-webchat-research";
import { resolveModeValue } from "@agent/lib/mode";

export default defineDynamic((context) => {
  if (
    !isMotiveChatChannel(context.channel.kind) ||
    !hasWebChatResearch(context)
  )
    return null;
  return resolveModeValue(context, {
    interactive: defineInstructions({
      content:
        "Task previews are data at request time. Use the selected taskId for corrections. Read the task for current status, missing figures or sources.",
    }),
  });
});
