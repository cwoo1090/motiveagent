import {
  createServer,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { openDartBytes } from "./opendart-http";

const fixture = vi.hoisted(() => ({ origin: "", key: "test-only-credential" }));
vi.mock("@shared/environment", () => ({
  env: {
    get DART_API_KEY() {
      return fixture.key;
    },
  },
}));
// Only the socket destination changes. Exercise Node's native streaming and
// redirect behavior without ever making a request to an external endpoint.
vi.mock("node:https", async () => {
  const { get } = await import("node:http");
  return {
    get(
      url: URL,
      options: RequestOptions,
      callback: (res: IncomingMessage) => void
    ) {
      if (url.origin !== "https://opendart.fss.or.kr")
        throw new Error("Unexpected destination");
      return get(
        new URL(url.pathname + url.search, fixture.origin),
        options,
        callback
      );
    },
  };
});

type Mode = "ok" | "redirect" | "oversize" | "bad-key" | "socket-error";
let mode: Mode = "ok";
let hits = 0;
const server = createServer((req, res) => {
  hits++;
  const target = new URL(req.url ?? "/", fixture.origin);
  if (
    target.searchParams.get("crtfc_key") !== fixture.key ||
    req.headers["user-agent"] !== "Motive/1.0"
  ) {
    res.writeHead(400).end();
    return;
  }
  switch (mode) {
    case "redirect":
      res.writeHead(302, { location: fixture.origin + "/rejected" }).end();
      return;
    case "oversize":
      res.write("1234");
      res.end("567890");
      return;
    case "bad-key":
      res.end(
        `<?xml version="1.0"?><result><status>010</status><message>${fixture.key}</message></result>`
      );
      return;
    case "socket-error":
      req.socket.destroy();
      return;
    case "ok":
      res.end("Hello");
      return;
  }
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = z.object({ port: z.number() }).parse(server.address());
  fixture.origin = `http://127.0.0.1:${String(port)}`;
});
afterAll(async () => {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
});
beforeEach(() => {
  mode = "ok";
  hits = 0;
  fixture.key = "test-only-credential";
});

it("appends only the server-owned key and works without framework fetch tracing", async () => {
  const bytes = await openDartBytes(
    "list.json",
    { crtfc_key: "untrusted" },
    256
  );
  expect(Buffer.from(bytes).toString("utf8")).toBe("Hello");
  expect(hits).toBe(1);
});
it("fails closed on redirects and streams responses under the configured byte limit", async () => {
  mode = "redirect";
  await expect(openDartBytes("corpCode.xml", {}, 256)).rejects.toThrow(
    "HTTP 302"
  );
  expect(hits).toBe(1);
  mode = "oversize";
  await expect(openDartBytes("document.xml", {}, 8)).rejects.toThrow(
    "too_large"
  );
});
it("translates provider and network errors without including their message or authenticated URL", async () => {
  mode = "bad-key";
  await expect(openDartBytes("document.xml", {}, 1_024)).rejects.toThrow(
    /^OpenDART request failed \(010\)\.$/u
  );
  mode = "socket-error";
  await expect(openDartBytes("list.json", {}, 1_024)).rejects.toThrow(
    /^OpenDART request failed \(network_error\)\.$/u
  );
  fixture.key = "";
  await expect(openDartBytes("list.json", {}, 1_024)).rejects.toThrow(
    "key_unavailable"
  );
  expect(hits).toBe(2);
});
