import { readFile } from "node:fs/promises";
import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import { env } from "./env";
import { applicationOrigin } from "./origin";

const eveDevServerSchema = z.object({ appRoot: z.string(), origin: z.url() });

export async function stopChatTaskWorker(taskId: string) {
  const response = await postInternalAgentRoute("/internal/chat-task/cancel", {
    taskId,
  });
  if (!response.ok) throw new Error("The task could not be stopped.");
}

export async function postInternalAgentRoute(
  route: string,
  body: Record<string, string>
) {
  const token = env.VERCEL_ENV ? await getVercelOidcToken() : undefined;
  const headers = new Headers({ "content-type": "application/json" });
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
    headers.set("x-vercel-trusted-oidc-idp-token", token);
  }
  return fetch(new URL(route, await agentOrigin()), {
    body: JSON.stringify(body),
    headers,
    method: "POST",
    redirect: "error",
  });
}

async function agentOrigin() {
  if (env.VERCEL_ENV && env.VERCEL_URL) return `https://${env.VERCEL_URL}`;
  if (env.NODE_ENV === "development") {
    // A separately launched Eve dev host takes precedence over a registry
    // left by an earlier Next.js sidecar in the same checkout.
    if (env.EVE_BASE_URL) {
      const url = new URL(env.EVE_BASE_URL);
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        (url.hostname === "localhost" ||
          url.hostname.endsWith(".localhost") ||
          url.hostname === "127.0.0.1" ||
          url.hostname === "[::1]")
      )
        return url.origin;
    }
    try {
      const registry = eveDevServerSchema.parse(
        JSON.parse(await readFile(".eve/next-dev-server.json", "utf8"))
      );
      if (registry.appRoot === process.cwd())
        return new URL(registry.origin).origin;
    } catch {
      // Standalone development does not create the Next.js server registry.
    }
  }
  return applicationOrigin();
}
