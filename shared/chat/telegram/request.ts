import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { z } from "zod";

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
