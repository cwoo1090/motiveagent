import { z } from "zod";

export const browserLoginHandoffSchema = z.object({
  browserSessionId: z.string().min(1),
  liveViewUrl: z.url().refine((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      ((url.hostname.endsWith(".kernel.sh") &&
        url.pathname.startsWith("/browser/live/")) ||
        (url.hostname === "api.kernel.com" &&
          url.pathname === "/browser/remote"))
    );
  }, "Expected a Kernel Live View URL."),
});

export const browserInputLifetimeMs = 10 * 60_000;
export const browserInputQuestionTitle = "브라우저 입력";

export function readBrowserInputPrompt(
  title: string | undefined,
  prompt: string
) {
  if (title !== browserInputQuestionTitle) return undefined;
  const boundary = prompt.lastIndexOf("\n\n");
  if (boundary < 0) return undefined;
  const liveViewUrl = prompt.slice(boundary + 2);
  if (
    !browserLoginHandoffSchema.shape.liveViewUrl.safeParse(liveViewUrl).success
  )
    return undefined;
  return { prompt: prompt.slice(0, boundary), liveViewUrl };
}
