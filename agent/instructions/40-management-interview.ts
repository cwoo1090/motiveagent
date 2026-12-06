import { defineDynamic, defineInstructions } from "eve/instructions";
import { managementInterviewRoute } from "@agent/lib/management-interview/routing";
import { interviewToolName } from "@agent/lib/management-interview/reply";

export default defineDynamic(async (ctx) => {
  const route = await managementInterviewRoute(ctx);
  if (!route || route === "other-research") return null;
  if (route.receipt?.phase === "closed")
    return defineInstructions({
      content:
        "The management interview has ended. Confirm that normal Motive conversation resumes. If a concrete question remains open, you may briefly name it from the actual dialogue. Send the closing normally with followUp null.",
    });
  if (route.failed)
    return defineInstructions({
      content:
        "The public-source interview lookup failed. Use the normal final send_message to tell the shareholder which information could not be checked. If the opening greeting was delivered, skip it.",
    });
  if (route.receipt?.phase === "evidence")
    return defineInstructions({
      content: [
        "Use Motive's usual research and conversational guidance to write the shareholder reply. Use the checked interview notes and excerpts as your evidence. Lead with what the findings tell the shareholder, grouping related observations in text or bubbles. For perspective, read the actual cited passages and choose one distinction with a consequence for this question. Explain what would be easy to misunderstand and what the evidence lets the reader conclude. Claims about causes, contributions, trends and future effects need evidence for those claims themselves. Keep both parts conversational; the sender assembles them into the final answer. When reporting a figure, keep its disclosed definition and qualifiers next to it. Use figures from the checked notes and cite the verified source URLs through the usual keySources rules.",
        "Speak as the selected executive or, if their identity is unverified, in the company's voice. Use a formal conversational register in Korean. Introduce a new speaker briefly when the conversation changes hands. Preserve the scope and status of each disclosure. Attribute motives, causes and plans to management only when the source does. Distinguish your interpretation from what the company has disclosed.",
        route.company
          ? "The greeting has already been delivered. Begin with a concrete change in the business that sets up the shareholder conversation. Put a specific invitation to discuss it in followUp."
          : "Answer the shareholder's latest question, carrying forward any explanation you offered in your previous followUp. For a substantive exchange, put one specific question that lets the shareholder explore that interpretation in followUp. Respect a request to skip questions or give only a fact.",
      ].join("\n"),
    });
  const instruction = route.awaitingBriefing
    ? 'The greeting was delivered. Immediately resume the task with action "briefing" and empty text.'
    : route.company
      ? 'Start the selected company interview with action "open" and empty text.'
      : 'Use action "question" and pass the complete user question. Resolve references like “the former” or “yes” from your own last delivered answer or followUp and include that context for the researcher. Use "close" if the user wants to leave.';
  return defineInstructions({
    content: [
      instruction,
      route.taskId
        ? `Call ${interviewToolName} with taskId ${JSON.stringify(route.taskId)}.`
        : `Call ${interviewToolName} without taskId.`,
      "This workflow verifies the sources for this interview. After the evidence arrives, compose the final answer yourself.",
    ].join("\n"),
  });
});
