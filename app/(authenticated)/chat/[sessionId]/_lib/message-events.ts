import type { SessionStreamEvent } from "eve/client";
import { calls, type SessionView } from "eve/events";
import { z } from "zod";
import { browserLoginHandoffSchema } from "@shared/browser/live-view";
import {
  sentMessages as projectSentMessages,
  type ChatDelivery as SharedChatDelivery,
} from "@shared/chat/deliveries";

export { chatTaskResultBubbles } from "@shared/chat/deliveries";

export type ChatDelivery = SharedChatDelivery & { liveViewUrl?: string };

const loginHandoffResult = z.object({
  status: z.literal("awaiting_login"),
  loginHandoff: browserLoginHandoffSchema,
});

export function sentMessages(view: SessionView) {
  const messagesByTurn = new Map<string, ChatDelivery[]>(
    projectSentMessages(view)
  );
  for (const call of calls(view, { kind: "tool", name: "run_browser" })) {
    const handoff = loginHandoffResult.safeParse(call.output);
    if (call.outcome !== "completed" || !call.turnId || !handoff.success)
      continue;
    const { liveViewUrl } = handoff.data.loginHandoff;
    const delivery = messagesByTurn
      .get(`${call.turnId}:assistant`)
      ?.find(
        (message) =>
          message.purpose === "final" &&
          message.parts.some(
            (part) => part.type === "text" && part.text.includes(liveViewUrl)
          )
      );
    if (!delivery || delivery.liveViewUrl) continue;

    delivery.liveViewUrl = liveViewUrl;
    delivery.parts = delivery.parts.flatMap((part) => {
      if (part.type !== "text" || !part.text.includes(liveViewUrl))
        return [part];
      const text = part.text
        .replace(/\[[^\]\n]+\]\(([^)\s]+)\)/gu, (link, href) =>
          href === liveViewUrl ? "" : link
        )
        .replaceAll(liveViewUrl, "")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
      return text ? [{ ...part, text }] : [];
    });
  }
  return messagesByTurn;
}

export function messageTimestamps(events: readonly SessionStreamEvent[]) {
  const timestamps = imessageTimestamps(events);

  for (const event of events) {
    const turnId = event.scope?.turnId;
    if (
      event.type === "content.completed" &&
      event.data.kind === "text" &&
      event.data.phase === "reply" &&
      turnId !== undefined
    ) {
      timestamps.set(`${turnId}:assistant`, event.meta.at);
    }
  }

  return timestamps;
}

export function imessageTimestamps(events: readonly SessionStreamEvent[]) {
  const timestamps = new Map<string, string>();

  for (const event of events) {
    if (event.type === "delivery.admitted") {
      timestamps.set(`${event.data.deliveryId}:user`, event.meta.at);
    }
    if (event.type === "delivery.consumed") {
      const id = `${event.data.deliveryId}:user`;
      if (!timestamps.has(id)) timestamps.set(id, event.meta.at);
    }
  }

  return timestamps;
}
