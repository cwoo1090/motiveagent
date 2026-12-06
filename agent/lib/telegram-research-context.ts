import { z } from "zod";
import { recentConfirmedTelegramResearch } from "@db/services/telegram-task-delivery";
import type { AccessScope } from "@shared/identity/access-scope";

// The receipt lookup is pinned to the current Eve session.
// Telegram supplies reply IDs; a missing quoted report must not select another.
export async function telegramResearchContext(
  owner: AccessScope,
  sessionId: string,
  quotedMessageId?: string | readonly string[]
) {
  const quoted = z
    .string()
    .regex(/^[1-9]\d*$/u)
    .transform(Number)
    .pipe(z.int().positive())
    .optional()
    .safeParse(quotedMessageId);
  if (!quoted.success) return [];
  const replyMessageId = quoted.data;
  const reports = await recentConfirmedTelegramResearch(owner, sessionId, {
    replyMessageId,
  });
  return reports
    .slice(0, 3)
    .map(({ title, originText, result, followUp }, index) => {
      const maxLength = replyMessageId ? 8000 : index === 0 ? 4000 : 600;
      return {
        title: title.slice(0, 200),
        originalQuestion: originText.slice(0, 400),
        answer: result.slice(0, maxLength),
        truncated: result.length > maxLength || undefined,
        followUp: followUp?.slice(0, 400),
      };
    });
}
