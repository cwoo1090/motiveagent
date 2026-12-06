import { SessionNotActiveError } from "eve/client";
import type { TelegramChannelConfig } from "eve/channels/telegram";

type HookContext = Parameters<
  NonNullable<TelegramChannelConfig["onMessage"]>
>[0];

// Pin cancellation to an existing turn on the verified conversation. Telegram's
// server timestamp is second-granular: a replay must not cancel a later turn.
export async function stopTelegramTurn(
  resolve: HookContext["resolveConversation"],
  conversation: number | undefined,
  sentAt: number | undefined
) {
  if (sentAt === undefined) return false;
  try {
    const session = await resolve(conversation);
    if (!session) return false;
    let turn: { id: string; at: number } | undefined;
    for await (const event of session.stream({ follow: false })) {
      if (event.type === "turn.started")
        turn = { id: event.data.turnId, at: Date.parse(event.meta.at) };
      else if (event.type === "turn.settled" && turn?.id === event.data.turnId)
        turn = undefined;
      else if (
        event.type === "delivery.consumed" &&
        turn &&
        event.data.turnId === turn.id
      )
        turn.at = Math.max(turn.at, Date.parse(event.meta.at));
    }
    if (!turn || !(turn.at <= sentAt * 1000)) return false;
    await session.cancel({ turnId: turn.id });
    return true;
  } catch (error) {
    if (SessionNotActiveError.is(error)) return false;
    throw error;
  }
}
