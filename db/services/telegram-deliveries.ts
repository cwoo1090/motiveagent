import { and, eq } from "drizzle-orm";
import { db, telegramDeliveries } from "@db";

/** The transport knows that Telegram did not accept this message. */
export class TelegramDeliveryRejected extends Error {}

export async function deliverTelegramOnce(
  chatId: string,
  deliveryId: string,
  send: () => Promise<string>
) {
  const key = and(
    eq(telegramDeliveries.chatId, chatId),
    eq(telegramDeliveries.deliveryId, deliveryId)
  );
  // Commit the claim before calling Telegram. A disconnected sender may have
  // posted the message even if it never received or saved the Bot API receipt.
  const [claim] = await db
    .insert(telegramDeliveries)
    .values({ chatId, deliveryId })
    .onConflictDoNothing()
    .returning({ id: telegramDeliveries.deliveryId });
  if (!claim) {
    const [prior] = await db
      .select({ messageId: telegramDeliveries.messageId })
      .from(telegramDeliveries)
      .where(key)
      .limit(1);
    if (prior?.messageId) return prior.messageId;
    throw new Error("The preceding Telegram delivery is unconfirmed.");
  }
  let messageId: string;
  try {
    messageId = await send();
  } catch (error) {
    if (error instanceof TelegramDeliveryRejected)
      await db.delete(telegramDeliveries).where(key);
    throw error;
  }
  await db.update(telegramDeliveries).set({ messageId }).where(key);
  return messageId;
}
