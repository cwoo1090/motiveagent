import {
  type CallObservation,
  type calls,
  reply,
  turn,
  type SessionView,
} from "eve/events";
import { z } from "zod";
import { chatTaskGroupReceiptSchema } from "@shared/chat/message-delivery";
import type { sentMessages } from "@shared/chat/webchat-deliveries";

const acceptedTask = z.object({
  taskId: z.string().min(1),
  status: z.enum(["running", "completed"]),
  retryAction: z.undefined().optional(),
});

// A delegated research-only reply has no parent answer bubble. The original
// user statement is still available when a real task was accepted.
export function isAcceptedWebChatTask(call: CallObservation) {
  if (call.outcome !== "completed") return false;
  if (call.name === "start-chat-task")
    return acceptedTask.safeParse(call.output).success;
  if (call.name !== "start-chat-tasks") return false;
  const receipt = chatTaskGroupReceiptSchema.safeParse(call.output);
  return (
    receipt.success &&
    receipt.data.tasks.some((task) => acceptedTask.safeParse(task).success)
  );
}

const failedDelivery = "답변을 보내지 못했어요. 다시 시도해 주세요.";

// Use the same final and immediate bubbles as WebChat, excluding delivery
// failures, progress updates and unpublished alternative answers.
export function visibleWebChatAnswer(
  view: SessionView,
  turnId: string,
  completedCalls: ReturnType<typeof calls>,
  messages: ReturnType<typeof sentMessages>
) {
  const written = messages.get(`${turnId}:assistant`) ?? [];
  const visible = written.filter(
    (m) =>
      m.purpose === "final" ||
      m.purpose === "immediate" ||
      (m.purpose === undefined &&
        completedCalls.some(
          (c) =>
            c.name === "send_message" &&
            (m.id === `${turnId}:assistant:${c.callId}` ||
              m.id.startsWith(`${turnId}:assistant:${c.callId}:bubble-`))
        ))
  );
  const answers = visible.flatMap((m) =>
    m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))
  );
  const deliveredAt = visible.at(-1)?.timestamp ?? turn(view, turnId)?.endedAt;
  if (!visible.length || !deliveredAt || answers.includes(failedDelivery))
    return null;
  if (
    visible.every((m) => m.id.includes(":final-reply")) &&
    !reply(view, turnId).some((part) => {
      if (part.kind !== "text" || part.phase !== "reply" || part.interrupted)
        return false;
      const parsed = z.string().trim().min(1).safeParse(part.value);
      return (
        parsed.success &&
        parsed.data !== "DELIVERY_COMPLETE" &&
        parsed.data !== "<eve-empty-delivery/>"
      );
    })
  )
    return null;
  return { answers, visible, deliveredAt };
}
