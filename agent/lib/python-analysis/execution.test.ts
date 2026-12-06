import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPythonAnalysis } from "./execution";

const provider = vi.hoisted(() => {
  const close = vi.fn<() => void>();
  const logs =
    vi.fn<
      (options: {
        signal: AbortSignal;
      }) => { stream: string; data: string }[] & { close: typeof close }
    >();
  const wait = vi
    .fn<(_options: { signal: AbortSignal }) => Promise<{ exitCode: number }>>()
    .mockResolvedValue({ exitCode: 0 });
  const writeFiles = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const cmd = { logs, wait };
  const runCommand = vi
    .fn<(options: { args: string[] }) => Promise<typeof cmd>>()
    .mockResolvedValue(cmd);
  const stop = vi
    .fn<(_options: { signal: AbortSignal }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const vm = { writeFiles, runCommand, stop };
  const create = vi
    .fn<(_options: { signal: AbortSignal }) => Promise<typeof vm>>()
    .mockResolvedValue(vm);
  return { close, logs, wait, writeFiles, runCommand, stop, create };
});

vi.mock("@vercel/oidc", () => ({ getVercelOidcToken: async () => "test" }));
vi.mock("@vercel/sandbox", () => ({ Sandbox: { create: provider.create } }));

const files = [{ path: "prices.json", content: '[{"close":"10"}]' }];
const input = { code: "print(2)", files };

function output(...entries: { stream: string; data: string }[]) {
  provider.logs.mockReturnValue(
    Object.assign(entries, { close: provider.close })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  output(
    { stream: "stdout", data: '{"mean":' },
    { stream: "stdout", data: "12.5}\n" }
  );
});

describe("Python sandbox execution", () => {
  it("runs the staged script offline and returns its JSON", async () => {
    await expect(runPythonAnalysis(input)).resolves.toEqual({
      status: "ok",
      result: { mean: 12.5 },
    });
    const signal = provider.create.mock.calls[0]?.[0].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(provider.create).toHaveBeenCalledWith({
      image: "vercel/sandbox/python:3.14",
      persistent: false,
      networkPolicy: "deny-all",
      resources: { vcpus: 1 },
      timeout: 60_000,
      signal,
    });
    expect(provider.writeFiles).toHaveBeenCalledWith(
      [...files, { path: "analysis.py", content: input.code }],
      { signal }
    );
    const args = provider.runCommand.mock.calls[0]?.[0].args ?? [];
    expect(args.slice(0, 2)).toEqual(["-I", "-c"]);
    expect(args[2]).toContain('run_name="__main__"');
    expect(args.slice(3)).toEqual(["prices.json"]);
    expect(provider.runCommand).toHaveBeenCalledWith({
      cmd: "python3",
      args,
      detached: true,
      timeoutMs: 20_000,
      signal,
    });
    expect(provider.stop).toHaveBeenCalledOnce();
  });

  // An optional system Python runs only this test-authored script; actual
  // worker code always runs in the isolated Vercel Sandbox.
  it.skipIf(spawnSync("python3", ["-V"]).status !== 0)(
    "preserves normal script semantics and reads staged files in order",
    async () => {
      const inputs = [
        { path: "z.json", content: '[{"끝":"7"}]' },
        { path: "a.json", content: '[["amount"],["9"]]' },
      ];
      const script = [
        "from __future__ import annotations",
        "import sys",
        "assert __name__ == '__main__' and sys.argv == ['analysis.py']",
        "def amount() -> ForwardAnnotation:",
        "    return int(load_rows()[0]['끝']) + int(load_rows(1)[1][0])",
        "emit({'합계': amount()})",
      ].join("\n");
      await runPythonAnalysis({ code: script, files: inputs });
      const args = provider.runCommand.mock.calls[0]?.[0].args;
      if (!args) throw new Error("Missing Python command.");
      const dir = mkdtempSync(join(tmpdir(), "motive-python-driver-"));
      try {
        for (const file of inputs)
          writeFileSync(join(dir, file.path), file.content);
        const path = join(dir, "analysis.py");
        writeFileSync(path, script);
        const executeDriver = () => {
          return spawnSync("python3", args, {
            cwd: dir,
            encoding: "utf8",
            timeout: 5000,
          });
        };
        const driven = executeDriver();
        expect(driven.stderr).toBe("");
        expect(driven.status).toBe(0);
        expect(driven.stdout.trim()).toBe('{"합계":16}');
        writeFileSync(path, "import json\nprint(json.dumps({'legacy': True}))");
        expect(executeDriver().stdout.trim()).toBe('{"legacy": true}');
        writeFileSync(path, "load_rows(2)");
        const invalid = executeDriver();
        expect(invalid.status).not.toBe(0);
        expect(invalid.stderr).toContain("zero-based index into 2 input files");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
  it.each(["", "prices: [1]", "NaN", '{"profit":1e999}', "9007199254740993"])(
    "rejects an unusable JSON result (%s)",
    async (data) => {
      output({ stream: "stdout", data });
      await expect(runPythonAnalysis(input)).resolves.toMatchObject({
        status: "error",
      });
      expect(provider.stop).toHaveBeenCalledOnce();
    }
  );

  it("stops streaming oversized output and releases the sandbox", async () => {
    provider.wait.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("Cancelled exit-status request"));
            },
            {
              once: true,
            }
          );
        })
    );
    output({ stream: "stderr", data: "가".repeat(11_000) });
    await expect(runPythonAnalysis(input)).resolves.toHaveProperty(
      "message",
      expect.stringContaining("32 KiB")
    );
    expect(provider.close).toHaveBeenCalledOnce();
    expect(provider.wait.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(provider.stop).toHaveBeenCalledOnce();
  });

  it("reports a bounded Python error for a correction", async () => {
    output({ stream: "stderr", data: "x".repeat(3000) + "KeyError: close" });
    provider.wait.mockResolvedValueOnce({ exitCode: 1 });
    const result = await runPythonAnalysis(input);
    expect(result).toHaveProperty(
      "message",
      expect.stringContaining("KeyError: close")
    );
    expect(JSON.stringify(result).length).toBeLessThan(1650);
    expect(provider.stop).toHaveBeenCalledOnce();
  });

  it("uses an independent cleanup signal when the turn is cancelled", async () => {
    const controller = new AbortController();
    provider.writeFiles.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("aborted request");
    });
    await expect(
      runPythonAnalysis({ ...input, signal: controller.signal })
    ).resolves.toHaveProperty("message", expect.stringContaining("cancelled"));
    expect(provider.runCommand).not.toHaveBeenCalled();
    expect(provider.stop.mock.calls[0]?.[0].signal.aborted).toBe(false);
  });

  it("keeps provider error details out of the worker's reply", async () => {
    provider.create.mockRejectedValueOnce(
      new Error("private provider response")
    );
    await expect(runPythonAnalysis(input)).resolves.toHaveProperty(
      "message",
      expect.not.stringContaining("private provider response")
    );
    expect(provider.runCommand).not.toHaveBeenCalled();
  });
});
