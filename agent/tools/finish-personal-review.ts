import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

export const privateResearchResultSchema = z.strictObject({
  status: z.enum(["completed", "held"]),
  summary: z.string().trim().min(1).max(2_000),
  limitation: z.string().trim().min(1).max(1_200),
});

const finishPersonalReview = defineTool({
  description:
    "Submit the private research result and end the assignment. Describe your conclusion and its limits in your own words. The runtime attaches the public documents you opened. Use held with the specific limitation when evidence is incomplete. This tool does not send the result to the user.",
  inputSchema: privateResearchResultSchema,
  outputSchema: privateResearchResultSchema,
  endsTurn: true,
  execute: (result) => result,
});

export default defineDynamic((context) =>
  context.channel.kind === "channel:chat-task" &&
  context.session.auth.initiator?.authenticator === "personal-review-worker"
    ? { "finish-personal-review": finishPersonalReview }
    : null
);
