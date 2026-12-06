import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import type { LookupAddress, LookupOptions } from "node:dns";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { downloadPublicTable } from "./download";

const fixture = vi.hoisted(() => ({
  origin: "",
  requests: new Array<{ url: URL; options: RequestOptions }>(),
  addresses: new Array<LookupAddress>(),
}));

// Use an offline origin for the HTTP stream while capturing the actual TLS
// options, including the lookup callback Node invokes when opening its socket.
vi.mock("node:https", async () => {
  const { get } = await import("node:http");
  return {
    get(url: URL, options: RequestOptions, done: (r: IncomingMessage) => void) {
      fixture.requests.push({ url, options });
      return get(
        new URL(url.pathname, fixture.origin),
        { signal: options.signal },
        done
      );
    },
  };
});
vi.mock("node:dns", () => ({
  lookup(
    _hostname: string,
    _options: LookupOptions,
    done: (e: null, answers: LookupAddress[]) => void
  ) {
    done(null, fixture.addresses);
  },
}));

const server = createServer((req, res) => {
  switch (req.url) {
    case "/redirect":
      res.writeHead(302, { location: "https://data.example.org/table" }).end();
      break;
    case "/unsupported":
      res.writeHead(302, { location: "http://data.example.org/table" }).end();
      break;
    case "/partial":
      res.writeHead(206, { "content-range": "bytes 0-2/48" }).end("a,b");
      break;
    case "/oversize":
      res.writeHead(200, { "content-length": 4 * 1024 * 1024 + 1 }).end();
      break;
    case "/compressed":
      res
        .writeHead(200, {
          "content-encoding": "gzip",
          "content-type": "text/csv; charset=windows-1252",
        })
        .end(gzipSync(Buffer.from([0x31, 0x2c, 0x80])));
      break;
    default:
      res
        .writeHead(200, { "content-type": "text/csv" })
        .end("\uFEFFyear,value\n2025,12");
  }
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fixture.origin =
    "http://127.0.0.1:" +
    String(z.object({ port: z.number() }).parse(server.address()).port);
});
beforeEach(() => {
  fixture.requests.length = 0;
  fixture.addresses = [];
});
afterAll(async () => {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
});

const freshSignal = () => new AbortController().signal;
it("reads a complete text response and reports its final public URL", async () => {
  const result = await downloadPublicTable(
    "https://source.example.org/redirect#section",
    freshSignal()
  );
  expect(result).toEqual({
    url: "https://data.example.org/table",
    contentType: "text/csv",
    body: "year,value\n2025,12",
  });
  expect(fixture.requests.map(({ url }) => url.host)).toEqual([
    "source.example.org",
    "data.example.org",
  ]);
  expect(fixture.requests[1]?.options.agent).toBe(false);
  expect(fixture.requests[1]?.options.lookup).toBeInstanceOf(Function);
});

it("uses only verified DNS results on the connection", async () => {
  await downloadPublicTable("https://source.example.org/table", freshSignal());
  const lookup = fixture.requests[0]?.options.lookup;
  if (!lookup) throw new Error("Missing socket DNS validation");
  fixture.addresses = [{ address: "1.1.1.1", family: 4 }];
  const result = vi.fn<Parameters<typeof lookup>[2]>();
  lookup("source.example.org", { all: true }, result);
  expect(result).toHaveBeenLastCalledWith(null, fixture.addresses);
  fixture.addresses.push({ address: "10.1.2.3", family: 4 });
  lookup("source.example.org", { all: true }, result);
  expect(result).toHaveBeenLastCalledWith(expect.any(Error), "");
});

it.each([
  "http://source.example.org",
  "https://user@source.example.org",
  "https://127.0.0.1",
  "https://[::1]",
])(
  "rejects a non-public or credentialed URL before any request: %s",
  async (url) => {
    await expect(downloadPublicTable(url, freshSignal())).rejects.toThrow(
      /public|source/iu
    );
    expect(fixture.requests).toHaveLength(0);
  }
);

it("validates redirects before sending a second request", async () => {
  await expect(
    downloadPublicTable("https://source.example.org/unsupported", freshSignal())
  ).rejects.toThrow("HTTPS");
  expect(fixture.requests).toHaveLength(1);
});

it.each(["partial", "oversize"])("rejects a %s response", async (path) => {
  await expect(
    downloadPublicTable("https://source.example.org/" + path, freshSignal())
  ).rejects.toThrow(/public|source/iu);
});

it("decodes a declared charset after bounded decompression", async () => {
  const result = await downloadPublicTable(
    "https://source.example.org/compressed",
    freshSignal()
  );
  expect(result.body).toBe("1,€");
});
