import type { AttachSessionFn } from "eve/channels";
import { SessionNotActiveError } from "eve/client";
import type { ScheduleToFn } from "eve/schedules";
import {
  beginTelegramReportPart,
  confirmTelegramReportPart,
  suppressUncertainTelegramReport,
  claimScheduledReport,
  finalizeScheduledReport,
  releaseScheduledReport,
} from "@db/services/scheduled-agent-jobs";
import {
  sendTelegramReport,
  TelegramDeliveryUncertain,
} from "@agent/lib/telegram-report";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  readTelegramSessionDestination,
  saveTelegramMessageAnchor,
} from "@db/services/telegram-message-anchors";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { readTelegramPilotEnv } from "@shared/environment";
import linq from "../../channels/linq";

type ClaimedScheduledReport = NonNullable<
  Awaited<ReturnType<typeof claimScheduledReport>>
>;

export async function dispatchScheduledReport(
  delivery: {
    readonly attachSession?: AttachSessionFn;
    readonly to: ScheduleToFn;
  },
  runId: string
) {
  const claimed = await claimScheduledReport(runId);
  const leaseToken = claimed?.run.reportLeaseToken;
  if (!claimed || !leaseToken) return;
  console.info("[scheduled-run] dispatching report", {
    channel: claimed.job.conversationChannel,
    reportSequence: claimed.run.reportSequence,
    runId: claimed.run.id,
    runStatus: claimed.run.status,
  });
  const attributes = scheduledReportAttributes(claimed, leaseToken);
  const options = {
    auth: {
      attributes,
      authenticator: "scheduled-result",
      issuer: "open-instinct",
      principalId: claimed.job.createdByUserId,
      principalType: "user" as const,
    },
    turnPolicy: "queue" as const,
  };
  try {
    if (claimed.job.conversationChannel === "telegram") {
      if (claimed.run.telegramReportPartInFlight)
        throw new TelegramDeliveryUncertain(
          "A previous Telegram report message was sent without a recorded acknowledgement."
        );
      const status = await deliverTelegramReport(claimed, leaseToken);
      await finalizeScheduledReport(
        claimed.run.id,
        leaseToken,
        status,
        status === "suppressed" ? { invitationRevoked: true } : undefined
      );
      return;
    }
    const prompt = scheduledReportPrompt(claimed);
    if (claimed.job.conversationChannel === "linq") {
      const session = await delivery
        .to(linq, {
          adapterName: "linq",
          threadId: claimed.job.conversationId,
        })
        .send(prompt, options);
      console.info("[scheduled-run] report session accepted", {
        channel: claimed.job.conversationChannel,
        reportSequence: claimed.run.reportSequence,
        runId: claimed.run.id,
        sessionId: session.sessionId,
      });
      return;
    }
    if (!delivery.attachSession) {
      throw new Error("Eve debug reports require an active session handle.");
    }
    let accepted;
    try {
      accepted = await delivery
        .attachSession(claimed.job.conversationId)
        .send(prompt, options);
    } catch (error) {
      if (
        !SessionNotActiveError.is(error) ||
        error.code !== "session_not_active"
      ) {
        throw error;
      }
      await finalizeScheduledReport(claimed.run.id, leaseToken, "suppressed");
      console.info("[scheduled-run] report session is no longer active", {
        channel: claimed.job.conversationChannel,
        reportSequence: claimed.run.reportSequence,
        runId: claimed.run.id,
      });
      return;
    }
    console.info("[scheduled-run] report turn accepted", {
      channel: claimed.job.conversationChannel,
      deliveryId: accepted.deliveryId,
      reportSequence: claimed.run.reportSequence,
      runId: claimed.run.id,
    });
  } catch (error) {
    if (error instanceof TelegramDeliveryUncertain) {
      await suppressUncertainTelegramReport(
        claimed.run.id,
        leaseToken,
        error.message
      );
      return;
    }
    const released = await releaseScheduledReport(
      claimed.run.id,
      leaseToken,
      error instanceof Error ? error.message : String(error)
    );
    console.warn("[scheduled-run] report dispatch failed", {
      cause: error,
      released,
      reportSequence: claimed.run.reportSequence,
      runId: claimed.run.id,
    });
  }
}

// Telegram replies are delivered to the server-recorded private chat. An expired
// invitation suppresses the report, including after a retry of a previous run.
async function deliverTelegramReport(
  { job, run }: ClaimedScheduledReport,
  leaseToken: string
) {
  const chatId = job.conversationId;
  const owner = accessScopeForUser(`telegram:${chatId}`);
  if (
    owner.userId !== job.createdByUserId ||
    owner.workspaceId !== job.workspaceId
  )
    return "suppressed";

  let text: string;
  if (run.pendingInputRequests) {
    text = run.pendingInputRequests
      .map(({ request }) =>
        [
          request.prompt,
          ...(request.options ?? []).map(
            ({ label }, i) => `${String(i + 1)}. ${label}`
          ),
        ].join("\n")
      )
      .join("\n\n");
  } else if (run.outcome?.kind === "result") {
    text = [run.outcome.summary, run.outcome.details]
      .filter(Boolean)
      .join("\n\n");
  } else if (run.outcome?.kind === "blocked") {
    text = [run.outcome.summary, run.outcome.userActionNeeded].join("\n\n");
  } else {
    return "suppressed";
  }

  const destination = job.telegramOriginSessionId
    ? await readTelegramSessionDestination(owner, job.telegramOriginSessionId)
    : undefined;
  if (
    destination &&
    (destination.chatId !== chatId ||
      destination.topicId !== (job.telegramTopicId ?? 0))
  )
    return "suppressed";
  let chartId: string | undefined;
  if (
    run.outcome?.kind === "result" &&
    run.outcome.artifacts?.length &&
    readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN
  ) {
    // Only verified private charts can become clickable attachments.
    const artifacts = await Promise.all(
      run.outcome.artifacts.map(({ id }) =>
        readWorkspacePriceChart(owner, id)
          .then((chart) => (chart ? id : undefined))
          .catch(() => undefined)
      )
    );
    chartId = artifacts.find((id) => id !== undefined);
  }
  return sendTelegramReport({
    deliveryId: `report:${run.id}`,
    chatId,
    topicId: job.telegramTopicId ?? undefined,
    replyToMessageId: job.replyAnchorMessageId ?? undefined,
    chartId,
    texts: [text],
    layout:
      !run.pendingInputRequests && run.outcome?.kind === "result"
        ? run.outcome.telegramLayout
        : undefined,
    startAt: run.telegramReportPartsSent,
    beforePart: (index) => beginTelegramReportPart(run.id, leaseToken, index),
    async checkpoint(nextPart, messageId) {
      if (job.telegramOriginSessionId) {
        await saveTelegramMessageAnchor(owner, {
          topicId: job.telegramTopicId ?? 0,
          sessionId: job.telegramOriginSessionId,
          messageId: String(messageId),
          conversationStart: destination?.conversationStart,
          chartId: nextPart === 1 ? chartId : undefined,
        });
      }
      await confirmTelegramReportPart(run.id, leaseToken, nextPart);
    },
  });
}

function scheduledReportPrompt(claimed: ClaimedScheduledReport) {
  const replyContext = claimed.job.replyAnchorMessageId
    ? `Reply handle: {"kind":"automation","id":"${claimed.job.id}"}. Pass this exact value as send_message.replyTo for every user-visible message about this scheduled task. Omit replyTo only when the message is genuinely unrelated to the scheduled task.`
    : "No reply handle is available for this automation. Omit send_message.replyTo.";
  if (claimed.run.pendingInputRequests) {
    return [
      "A background scheduled run is waiting for the user before it can continue.",
      `Original task: ${claimed.job.prompt}`,
      `Scheduled for: ${claimed.run.scheduledFor.toISOString()}`,
      replyContext,
      `Internal run ID: ${claimed.run.id}`,
      `Pending request: ${JSON.stringify(claimed.run.pendingInputRequests)}`,
      "First check whether the existing conversation clearly answers the request. If it does, call schedules-answer now. Otherwise ask the user clearly, keeping the internal run ID out of the user-visible message so schedules-answer can resume this run after they reply.",
    ].join("\n\n");
  }
  if (!claimed.run.outcome) {
    throw new Error("A completed scheduled run requires an outcome.");
  }
  return [
    "A background scheduled run has completed.",
    `Original task: ${claimed.job.prompt}`,
    `Scheduled for: ${claimed.run.scheduledFor.toISOString()}`,
    replyContext,
    `Worker outcome: ${JSON.stringify(claimed.run.outcome)}`,
  ].join("\n\n");
}

function scheduledReportAttributes(
  claimed: ClaimedScheduledReport,
  leaseToken: string
) {
  const attributes = new Map<string, string>([
    ["conversationChannel", claimed.job.conversationChannel],
    ["conversationId", claimed.job.conversationId],
    ["scheduleId", claimed.job.id],
    ["scheduledReportLeaseToken", leaseToken],
    ["scheduledReportSequence", String(claimed.run.reportSequence)],
    ["scheduledRunId", claimed.run.id],
    ["workspaceId", claimed.job.workspaceId],
  ]);
  if (
    claimed.job.conversationChannel === "linq" &&
    claimed.job.replyAnchorMessageId
  ) {
    attributes.set(
      "linqReplyAnchorMessageId",
      claimed.job.replyAnchorMessageId
    );
  }
  if (claimed.run.workerSessionId) {
    attributes.set("scheduledRunSessionId", claimed.run.workerSessionId);
  }
  return Object.fromEntries(attributes);
}
