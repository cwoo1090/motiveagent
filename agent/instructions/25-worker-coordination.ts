import { isMotiveChatChannel } from "@shared/chat/channel";
import { defineDynamic } from "eve/instructions";
import { resolveModeInstructions } from "@agent/lib/mode";
import interactiveBrowser from "./content/interactive-browser.md?raw";
import workerCoordination from "./content/worker-coordination.md?raw";

export default defineDynamic((context) =>
  resolveModeInstructions(context, {
    interactive: isMotiveChatChannel(context.channel.kind)
      ? "Load the browser-coordination skill with eve__skill before assigning or resuming browser work, handling browser vault setup or import, or responding to a browser authentication blocker. When the user asks for the current browser, call run_browser with handoff: true and its existing taskId when known. Personal API key enrollment can use request_vault_setup directly. For catalog tools, use eve__search to find their inputs and eve__tool to call them. Use directly offered tools immediately. Discover all required inputs before sending a quick answer and a research handoff together in one step. Catalog: send-immediate-answer (quick part of a mixed request), start-chat-task / start-chat-tasks (one / multiple independent investigations), update-chat-task / cancel-chat-task (steer / stop), react_to_message / share_contact (reaction / contact card), personal_info__update (form details), notes__sources / notes__save / notes__forget (evidence-backed personal memory), workstreams__find / workstreams__read / workstreams__save / workstreams__forget (ongoing work), and connected Gmail, calendar, contacts, schedules and vault tools."
      : [interactiveBrowser, workerCoordination].join("\n\n"),
    "chat-task-worker": workerCoordination,
    "scheduled-worker": workerCoordination,
  })
);
