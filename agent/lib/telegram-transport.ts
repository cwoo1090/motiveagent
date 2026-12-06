import { AsyncLocalStorage } from "node:async_hooks";
import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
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
const enabledLinkPreview = z.object({
  is_disabled: z.literal(false),
  url: z.httpUrl(),
});

// Both Bot API methods and private file downloads carry the bot token in
// the URL path. Keep it out of traces, redirects, caches and network errors.
export async function telegramRequest(
  input: RequestInfo | URL,
  init?: RequestInit
) {
  try {
    // Preview only explicitly selected links sent as their own message.
    const url = input instanceof Request ? input.url : input.toString();
    if (init?.method === "POST" && url.endsWith("/sendMessage")) {
      const json = z.string().parse(init.body);
      const message = z.record(z.string(), z.unknown()).parse(JSON.parse(json));
      const preview = enabledLinkPreview.safeParse(
        message.link_preview_options
      ).data;
      init = {
        ...init,
        body: JSON.stringify({
          ...message,
          link_preview_options:
            preview && preview.url === message.text
              ? preview
              : { is_disabled: true },
        }),
      };
    }
    return await context.with(suppressTracing(context.active()), () =>
      fetch(input, { ...init, redirect: "error", cache: "no-store" })
    );
  } catch {
    throw new Error("Telegram request could not be completed.");
  }
}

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
