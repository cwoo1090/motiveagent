import { lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import ipaddr from "ipaddr.js";

const byteLimit = 4 * 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
class DownloadError extends Error {}

function isPublicAddress(value: string) {
  const address = ipaddr.parse(value);
  return (
    address.range() === "unicast" &&
    (!(address instanceof ipaddr.IPv6) ||
      address.match(ipaddr.IPv6.parse("2000::"), 3))
  );
}

function publicUrl(input: string, base?: URL) {
  const url = URL.parse(input, base);
  if (url?.protocol !== "https:" || url.username || url.password)
    throw new DownloadError("Select a public HTTPS URL without credentials.");
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (
    isIP(hostname)
      ? !isPublicAddress(hostname)
      : !hostname.includes(".") ||
        /\.(?:localhost|local|internal)$/iu.test(hostname)
  )
    throw new DownloadError("The source must have a public internet address.");
  url.hash = "";
  return url;
}

// Validate the addresses returned to the socket itself. Keeping the original
// URL on the request preserves the hostname used for SNI and TLS verification.
const lookupPublic: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) {
      callback(error, "");
      return;
    }
    if (
      !addresses.length ||
      addresses.some(({ address }) => !isPublicAddress(address))
    ) {
      callback(
        new DownloadError("The source must have a public internet address."),
        ""
      );
      return;
    }
    const selected =
      options.family === 4 || options.family === 6
        ? addresses.filter(({ family }) => family === options.family)
        : addresses;
    const first = selected[0];
    if (!first) {
      callback(
        new DownloadError("No public address is available for the source."),
        ""
      );
      return;
    }
    if (options.all) {
      callback(null, selected);
      return;
    }
    callback(null, first.address, first.family);
  });
};

async function readBody(response: IncomingMessage) {
  if (Number(response.headers["content-length"]) > byteLimit)
    throw new DownloadError(
      "The source exceeds the 4 MiB table download limit."
    );
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk))
      throw new DownloadError("Invalid source response.");
    length += chunk.length;
    if (length > byteLimit)
      throw new DownloadError(
        "The source exceeds the 4 MiB table download limit."
      );
    chunks.push(chunk);
  }
  if (!response.complete)
    throw new DownloadError("The source response was incomplete.");
  const input = Buffer.concat(chunks, length);
  const options = { maxOutputLength: byteLimit };
  switch (response.headers["content-encoding"]?.trim().toLowerCase()) {
    case undefined:
    case "identity":
      return input;
    case "gzip":
      return gunzipSync(input, options);
    case "br":
      return brotliDecompressSync(input, options);
    case "deflate":
      return inflateSync(input, options);
    default:
      throw new DownloadError(
        "The source uses an unsupported compression format."
      );
  }
}

function decodeBody(data: Buffer, contentType: string) {
  let charset = /\bcharset\s*=\s*["']?([^;"'\s]+)/iu.exec(contentType)?.[1];
  if (data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])))
    charset = "utf-8";
  else if (data.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])))
    charset = "utf-16le";
  else if (data.subarray(0, 2).equals(Buffer.from([0xfe, 0xff])))
    charset = "utf-16be";
  else if (!charset && /html/iu.test(contentType)) {
    charset = /<meta\b[^>]*?\bcharset\s*=\s*["']?([^;"'\s/>]+)/iu.exec(
      data.subarray(0, 1024).toString("latin1")
    )?.[1];
  }
  try {
    return new TextDecoder(charset ?? "utf-8", { fatal: true }).decode(data);
  } catch {
    throw new DownloadError("The source text encoding could not be decoded.");
  }
}

export async function downloadPublicTable(input: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  let url = publicUrl(input);
  try {
    // Each redirect must be resolved and validated before opening a new socket.
    // oxlint-disable eslint/no-await-in-loop
    for (let hop = 0; hop <= 5; hop++) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(
          url,
          {
            agent: false,
            lookup: lookupPublic,
            signal: deadline,
            headers: {
              accept: "text/csv, text/html, application/xhtml+xml, */*;q=0.1",
              "accept-encoding": "identity",
              "user-agent": "Motive/1.0",
            },
          },
          resolve
        ).once("error", reject);
      });
      try {
        const status = response.statusCode ?? 0;
        if (redirectStatuses.has(status) && response.headers.location) {
          url = publicUrl(response.headers.location, url);
          continue;
        }
        if (status !== 200 || response.headers["content-range"])
          throw new DownloadError(
            `The source did not return a complete table (HTTP ${String(status)}).`
          );
        const contentType = response.headers["content-type"] ?? "";
        const bytes = await readBody(response);
        return {
          url: url.href,
          contentType,
          body: decodeBody(bytes, contentType),
        };
      } finally {
        response.destroy();
      }
    }
    // oxlint-enable eslint/no-await-in-loop
    throw new DownloadError("The source redirected too many times.");
  } catch (error) {
    deadline.throwIfAborted();
    if (error instanceof DownloadError) throw error;
    throw new DownloadError(
      "The public table could not be downloaded within the request limits."
    );
  }
}
