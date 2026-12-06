import { AsyncLocalStorage } from "node:async_hooks";
import { telegramRequest } from "@shared/chat/telegram/request";
export { telegramRequest } from "@shared/chat/telegram/request";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const progressDeadline = new AsyncLocalStorage<AbortSignal>();

// A best-effort progress bubble must not hold the answer behind Telegram's
// flood-control delay or a slow connection. Final delivery keeps its own policy.
export function withTelegramProgressDeadline<T>(send: () => Promise<T>) {
  return progressDeadline.run(AbortSignal.timeout(1_500), send);
}

const floodControl = z.object({
  ok: z.literal(false),
  error_code: z.literal(429),
  parameters: z.object({ retry_after: z.int().min(0).max(30) }),
});
// Eve may split one long sendMessage into several Bot API calls. Only retry the
// physical request Telegram explicitly rejected, never its accepted predecessors.
export const fetchTelegram: typeof fetch = async (input, init) => {
  const deadline = progressDeadline.getStore();
  if (deadline) {
    const signal = init?.signal
      ? AbortSignal.any([deadline, init.signal])
      : deadline;
    return telegramRequest(input, { ...init, signal });
  }
  const response = await telegramRequest(input, init);
  if (
    response.status !== 429 ||
    init?.method !== "POST" ||
    input instanceof Request ||
    !(
      (String(input).endsWith("/sendMessage") &&
        z.string().safeParse(init.body).success) ||
      (String(input).endsWith("/sendPhoto") && init.body instanceof FormData)
    )
  )
    return response;
  const error = floodControl.safeParse(
    await response
      .clone()
      .json()
      .catch(() => null)
  );
  if (!error.success) return response;
  await response.body?.cancel();
  await delay(error.data.parameters.retry_after * 1_000, undefined, {
    signal: init.signal ?? undefined,
  });
  return telegramRequest(input, init);
};
