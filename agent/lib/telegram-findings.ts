import { getPublishedChatFinding } from "@db/services/chat-findings";
import {
  readTelegramSessionDestination,
  saveTelegramMessageAnchor,
} from "@db/services/telegram-message-anchors";
import {
  checkpointFindingPart,
  claimTelegramFinding,
  finishTelegramFinding,
  startFindingPart,
} from "@db/services/telegram-finding-deliveries";
import { env } from "@shared/environment";
import { runtimePersonalNoteNamespace } from "./personal-note-namespace";
import {
  sendTelegramReport,
  TelegramDeliveryUncertain,
} from "./telegram-report";

export async function deliverPendingTelegramFinding() {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return;
  const namespace = runtimePersonalNoteNamespace();
  const job = await claimTelegramFinding(namespace);
  if (!job) return;
  const scope = { userId: job.userId, workspaceId: job.workspaceId };
  try {
    const destination = await readTelegramSessionDestination(
      scope,
      job.sessionId
    );
    if (!destination) {
      // The channel may still be committing its original message acknowledgment.
      await finishTelegramFinding(job, "pending");
      return;
    }
    const finding = await getPublishedChatFinding(
      namespace,
      scope,
      job.sessionId,
      job.findingId
    );
    if (!finding || scope.userId !== "telegram:" + destination.chatId) {
      await finishTelegramFinding(job, "suppressed");
      return;
    }
    const chartId = finding.kind === "chart" ? finding.chartId : undefined;
    let text = finding.text;
    if (finding.kind !== "chart") {
      const label = finding.sourceLabel.replace(/[\\`*_[\]<>~]/gu, "\\$&");
      const url = new URL(finding.sourceUrl).href
        .replaceAll("(", "%28")
        .replaceAll(")", "%29");
      text += `\n\n[${label}](${url})`;
    }
    const result = await sendTelegramReport({
      deliveryId: `finding:${job.findingId}`,
      chatId: destination.chatId,
      topicId: destination.topicId,
      chartId,
      texts: [text],
      startAt: job.nextPart,
      beforePart: (index) => startFindingPart(job, index),
      checkpoint: async (nextPart, messageId) => {
        await saveTelegramMessageAnchor(scope, {
          sessionId: job.sessionId,
          topicId: destination.topicId,
          conversationStart: destination.conversationStart,
          messageId: String(messageId),
          chartId,
          findingId: job.findingId,
        });
        await checkpointFindingPart(job, nextPart);
      },
    });
    await finishTelegramFinding(job, result);
  } catch (error) {
    await finishTelegramFinding(
      job,
      error instanceof TelegramDeliveryUncertain ? "uncertain" : "pending"
    );
    console.warn("[telegram] follow-up notification was not confirmed");
  }
}
