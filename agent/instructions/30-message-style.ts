import { defineDynamic } from "eve/instructions";
import { resolveModeInstructions } from "@agent/lib/mode";
import messageStyle from "./content/message-style.md?raw";
import { motiveVoice, notificationStyle } from "@agent/lib/notifications/style";

const chatStyle = [motiveVoice, messageStyle].join("\n\n");

export default defineDynamic((context) =>
  resolveModeInstructions(context, {
    interactive: chatStyle,
    "chat-task-worker": chatStyle,
    "scheduled-report": [motiveVoice, notificationStyle].join("\n\n"),
  })
);
