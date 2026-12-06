import { isMotiveChatChannel } from "@shared/chat/channel";
import { defineDynamic, defineSkill } from "eve/skills";
import { resolveModeValue } from "@agent/lib/mode";
import interactiveBrowser from "@agent/instructions/content/interactive-browser.md?raw";
import workerCoordination from "@agent/instructions/content/worker-coordination.md?raw";

const browserCoordination = defineSkill({
  description:
    "Assign or resume browser work, handle authentication or vault setup, or deliver browser results and artifacts.",
  content: [interactiveBrowser, workerCoordination].join("\n\n"),
});

export default defineDynamic((context) =>
  isMotiveChatChannel(context.channel.kind)
    ? resolveModeValue(context, { interactive: browserCoordination })
    : null
);
