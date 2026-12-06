import { get } from "node:https";
import type { IncomingMessage } from "node:http";
import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { env } from "@shared/environment";

type Endpoint =
  | "list.json"
  | "corpCode.xml"
  | "document.xml"
  | "fnlttSinglAcnt.json"
  | "fnlttSinglAcntAll.json";

export class OpenDartError extends Error {
  constructor(readonly status: string) {
    super(`OpenDART request failed (${status}).`);
  }
}

export async function openDartBytes(
  endpoint: Endpoint,
  params: Record<string, string>,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const key = env.DART_API_KEY;
  if (!key) throw new OpenDartError("key_unavailable");
  const url = new URL(`https://opendart.fss.or.kr/api/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  url.searchParams.set("crtfc_key", key);

  // OpenDART requires the credential in its query string. Bypass framework
  // fetch caching/instrumentation, suppress HTTP tracing, and never redirect.
  try {
    const response = await context.with(
      suppressTracing(context.active()),
      () =>
        new Promise<IncomingMessage>((resolve, reject) => {
          get(
            url,
            {
              headers: { "user-agent": "Motive/1.0" },
              signal: signal
                ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
                : AbortSignal.timeout(15_000),
            },
            resolve
          ).once("error", reject);
        })
    );
    const statusCode = response.statusCode ?? 0;
    if (statusCode < 200 || statusCode >= 300) {
      response.destroy();
      throw new OpenDartError(`HTTP ${String(statusCode)}`);
    }
    if (Number(response.headers["content-length"]) > maxBytes) {
      response.destroy();
      throw new OpenDartError("too_large");
    }

    const chunks: Buffer[] = [];
    let length = 0;
    for await (const part of response) {
      if (!Buffer.isBuffer(part)) throw new OpenDartError("invalid_response");
      length += part.length;
      if (length > maxBytes) {
        response.destroy();
        throw new OpenDartError("too_large");
      }
      chunks.push(part);
    }

    const bytes = Buffer.concat(chunks, length);
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) return bytes;
    const prefix = bytes.subarray(0, 4_096).toString("utf8").trimStart();
    const status =
      (prefix.startsWith("{")
        ? /(?:^\{\s*|,\s*)"status"\s*:\s*"(\d{3})"/u.exec(prefix)?.[1]
        : undefined) ??
      /^(?:<\?xml[^>]*>\s*)?<result>\s*<status>(\d{3})<\/status>/u.exec(
        prefix
      )?.[1];
    if (status && status !== "000") throw new OpenDartError(status);
    return bytes;
  } catch (error) {
    // Both upstream messages and network errors can contain the request URL.
    if (error instanceof OpenDartError) throw error;
    throw new OpenDartError("network_error");
  }
}
