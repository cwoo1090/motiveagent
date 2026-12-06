import type { JsonValue } from "eve/events";
import { getVercelOidcToken } from "@vercel/oidc";
import { type Command, Sandbox } from "@vercel/sandbox";
import { z } from "zod";

const outputLimit = 32 * 1024;
const inputLimit = 8 * 1024 * 1024;
const lifetimeMs = 60_000;

// Keep the authored script intact for tracebacks, future imports and replay.
// File paths are trusted argv entries, never interpolated into Python code.
const pythonDriver = `import json, runpy, sys

paths = tuple(sys.argv[1:])
sys.argv[:] = ["analysis.py"]

def load_rows(index=0):
    if type(index) is not int or not 0 <= index < len(paths):
        raise IndexError(f"load_rows needs a zero-based index into {len(paths)} input files")
    with open(paths[index], encoding="utf-8") as source:
        return json.load(source)

def emit(value):
    print(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")))

runpy.run_path("analysis.py", init_globals={"load_rows": load_rows, "emit": emit}, run_name="__main__")`;

function failure(message: string) {
  return { status: "error", message } as const;
}

function parseResult(text: string) {
  try {
    const value: unknown = JSON.parse(text, (_key, entry: JsonValue) => {
      if (Number.isInteger(entry) && !Number.isSafeInteger(entry))
        throw new Error("Unrepresentable number");
      return entry;
    });
    return { status: "ok", result: z.json().parse(value) } as const;
  } catch {
    return failure(
      "Print one valid JSON result. Use null for missing values and strings for very large integers."
    );
  }
}

class OutputTooLarge extends Error {}

async function collectOutput(logs: ReturnType<Command["logs"]>) {
  let stdout = "";
  let stderr = "";
  let bytes = 0;
  for await (const log of logs) {
    bytes += Buffer.byteLength(log.data);
    if (bytes > outputLimit) throw new OutputTooLarge();
    if (log.stream === "stdout") stdout += log.data;
    else stderr += log.data;
  }
  return { stdout, stderr };
}

export async function runPythonAnalysis({
  code,
  files,
  signal,
}: {
  code: string;
  files: { path: string; content: string }[];
  signal?: AbortSignal;
}) {
  if (
    !files.every(({ path }) => /^[a-zA-Z0-9_-]+\.json$/u.test(path)) ||
    files.reduce((bytes, file) => bytes + Buffer.byteLength(file.content), 0) >
      inputLimit
  )
    return failure("The dataset files are invalid or exceed the 8 MiB limit.");

  const deadline = AbortSignal.timeout(lifetimeMs);
  const runSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let sandbox: Sandbox | undefined;
  try {
    runSignal.throwIfAborted();
    // The SDK can start an interactive device login in a developer terminal.
    // Resolve the linked project's OIDC identity before that fallback is reached.
    if (process.stdin.isTTY && process.stdout.isTTY) await getVercelOidcToken();
    sandbox = await Sandbox.create({
      image: "vercel/sandbox/python:3.14",
      persistent: false,
      networkPolicy: "deny-all",
      resources: { vcpus: 1 },
      timeout: lifetimeMs,
      signal: runSignal,
    });
    await sandbox.writeFiles(
      [...files, { path: "analysis.py", content: code }],
      {
        signal: runSignal,
      }
    );
    // This SDK buffers all output for an attached command. Stream a detached
    // command so the host can stop reading and release the VM at the byte limit.
    const command = await sandbox.runCommand({
      cmd: "python3",
      args: ["-I", "-c", pythonDriver, ...files.map((file) => file.path)],
      detached: true,
      timeoutMs: 20_000,
      signal: runSignal,
    });
    const stopReading = new AbortController();
    const readSignal = AbortSignal.any([runSignal, stopReading.signal]);
    const logs = command.logs({ signal: readSignal });
    try {
      // Log streaming and exit status are independent requests to the VM.
      const [{ stdout, stderr }, { exitCode }] = await Promise.all([
        collectOutput(logs),
        command.wait({ signal: readSignal }),
      ]);
      if (exitCode !== 0)
        return failure(
          `Python exited with code ${String(exitCode)}. ${stderr.trim().slice(-1500) || "Check the code and the 20-second execution limit."}`
        );
      return parseResult(stdout);
    } finally {
      stopReading.abort();
      logs.close();
    }
  } catch (error) {
    if (error instanceof OutputTooLarge)
      return failure(
        "Output exceeded 32 KiB. Return a smaller summary or table."
      );
    if (signal?.aborted) return failure("Python analysis was cancelled.");
    if (deadline.aborted) return failure("Python analysis timed out.");
    // SDK exceptions may contain provider request details or credentials.
    return failure(
      "Vercel Sandbox is unavailable. Check sandbox authentication and availability."
    );
  } finally {
    if (sandbox) {
      // Cancellation must not cancel cleanup. The VM also has a server-side expiry.
      await sandbox.stop({ signal: AbortSignal.timeout(5_000) }).catch(() => {
        console.warn("[python-analysis] sandbox cleanup unavailable");
      });
    }
  }
}
