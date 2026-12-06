import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { noReply } from "eve/tools/no_reply";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import { onDemandInChat } from "@agent/lib/chat-tools";
import { scheduledReportIdentity } from "@agent/lib/schedules/identity";
import { postScheduledRunRoute } from "@agent/lib/schedules/request";
import { scheduleOwner } from "@agent/lib/schedules/tools";
import {
  getScheduledAgentRunInput,
  getScheduledAgentRunInputForReport,
} from "@db/services/scheduled-agent-jobs";

export const answerSchedule = defineTool({
  description:
    "Resume a scheduled task that is waiting for input. During scheduled reporting, use existing conversation context when it clearly answers the request. During an interactive turn, pass the user's answer exactly as given.",
  inputSchema: z.strictObject({
    answer: z.string().trim().min(1).max(8_000),
    runId: z.uuid(),
  }),
  async execute({ answer, runId }, context) {
    const pending = await pendingScheduledRun(context, runId);
    if (!pending) {
      throw new Error("That scheduled task is not waiting for input.");
    }
    const response = await postScheduledRunRoute(
      "/internal/scheduled-run/respond",
      {
        answer,
        leaseToken: pending.leaseToken,
        runId: pending.runId,
      }
    );
    if (response.status !== 202) {
      throw new Error(
        response.status === 422
          ? "That answer does not match the pending choices."
          : "The scheduled task could not be resumed."
      );
    }
    return { resumed: true, runId };
  },
});

export default defineDynamic((context) =>
  resolveModeValue(context, {
    interactive: {
      "schedules-answer": onDemandInChat(context, answerSchedule),
    },
    "scheduled-worker": { no_reply: noReply },
    "scheduled-report": { "schedules-answer": answerSchedule },
  })
);

async function pendingScheduledRun(context: ToolContext, runId: string) {
  function ownerInput() {
    const owner = scheduleOwner(context);
    return getScheduledAgentRunInput(owner.scope, owner.conversation, runId);
  }
  const resolvePending = resolveModeValue(context, {
    interactive: ownerInput,
    "scheduled-report": () => {
      const report = scheduledReportIdentity(context.session.auth);
      if (!report || report.runId !== runId) {
        throw new Error("This reporting turn cannot resume that run.");
      }
      return getScheduledAgentRunInputForReport(
        report.runId,
        report.leaseToken
      );
    },
  });
  return resolvePending?.();
}
