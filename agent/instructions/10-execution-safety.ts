import { defineDynamic } from "eve/instructions";
import { resolveModeInstructions } from "@agent/lib/mode";
import executionSafety from "./content/execution-safety.md?raw";

export default defineDynamic((context) =>
  resolveModeInstructions(context, {
    interactive: executionSafety,
    "chat-task-worker": executionSafety,
    "scheduled-worker": executionSafety,
  })
);
