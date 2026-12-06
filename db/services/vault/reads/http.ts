import type { z } from "zod";
import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";

export class ProviderResponseError extends Error {
  constructor(readonly status: number) {
    super("The service did not accept the request.");
  }
}

// Callers own the fixed official origin, method and path. Never return remote
// error bodies (which may contain credentials) to the model, logs or user.
export async function providerJson<T>(
  schema: z.ZodType<T>,
  url: URL | string,
  init: RequestInit
): Promise<T> {
  const response = await context.with(suppressTracing(context.active()), () =>
    fetch(url, { ...init, cache: "no-store", redirect: "error" })
  );
  if (!response.ok)
    throw new ProviderResponseError(
      response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") === "0"
        ? 429
        : response.status
    );
  return schema.parse(await response.json());
}
