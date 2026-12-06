import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { constants, homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);
const keyFormat = /^[!-~]{40}$/u;
const projectConfig = z.object({ workspaceId: z.uuid() });
const projectManifest = z.object({
  name: z.literal("trading-history"),
  scripts: z.object({
    "infisical:machine-auth:run": z.literal(
      "node scripts/infisical-machine-auth/run.mjs"
    ),
  }),
});
const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
const abort = new AbortController();
let child: ChildProcess | undefined;
let interrupted: number | undefined;

for (const signal of signals) {
  process.on(signal, () => {
    interrupted = 128 + constants.signals[signal];
    abort.abort();
    if (!child?.pid) return;
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        throw error;
    }
  });
}

async function getDartKey(environment: NodeJS.ProcessEnv) {
  const existing = environment.DART_API_KEY?.trim();
  if (existing) {
    if (!keyFormat.test(existing))
      throw new Error("DART_API_KEY must be a 40-character OpenDART API key.");
    return existing;
  }
  const checkout = environment.MOTIVE_DART_SECRET_REPO?.trim();
  const cwd = checkout ? resolve(checkout) : join(homedir(), "trading-history");
  let projectId: string | undefined;
  try {
    const [config, manifest] = await Promise.all([
      readFile(join(cwd, ".infisical.json"), "utf8"),
      readFile(join(cwd, "package.json"), "utf8"),
    ]);
    projectManifest.parse(JSON.parse(manifest));
    projectId = projectConfig.parse(JSON.parse(config)).workspaceId;
  } catch {
    // Report only the expected project location, never the configuration.
  }
  if (!projectId) {
    throw new Error(
      "Set MOTIVE_DART_SECRET_REPO to the linked trading-history checkout, or provide DART_API_KEY in the server environment."
    );
  }

  // Capture only this single secret in memory. Infisical stdout and error
  // output must never be inherited by the terminal or included in an exception.
  try {
    const { stdout } = await execute(
      "pnpm",
      [
        "--silent",
        "infisical:machine-auth:run",
        "--",
        "infisical",
        "secrets",
        "get",
        "DART_API_KEY",
        "--env=dev",
        "--path=/web",
        `--projectId=${projectId}`,
        "--plain",
        "--silent",
      ],
      {
        cwd,
        env: environment,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 16_384,
        signal: abort.signal,
      }
    );
    const value = stdout.trim();
    if (keyFormat.test(value)) return value;
  } catch {
    // The CLI error can contain stdout, including the secret itself.
  }
  throw new Error(
    "Could not load DART_API_KEY from Infisical Development /web. Check the trading-history machine identity."
  );
}

async function run() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const command = args.shift();
  if (!command) throw new Error("Usage: pnpm dart:run -- <command> [args...]");

  // The app retains the caller's own environment. Machine identity access is
  // confined to the retrieval subprocess, and no other /web secret is fetched.
  // oxlint-disable-next-line eslint/no-restricted-properties -- this launcher forwards its caller's environment after removing the authentication context.
  const callerEnvironment = process.env;
  const environment = {
    ...Object.fromEntries(
      Object.entries(callerEnvironment).filter(
        ([name]) => !name.startsWith("INFISICAL_")
      )
    ),
    NODE_ENV: callerEnvironment.NODE_ENV,
  };
  const key = await getDartKey(environment);
  if (abort.signal.aborted) return interrupted;
  return await new Promise<number>((done) => {
    const running = spawn(command, args, {
      env: { ...environment, DART_API_KEY: key },
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    child = running;
    running.once("error", () => {
      console.error("Could not start the requested command.");
      done(1);
    });
    running.once("close", (code, signal) => {
      done(
        interrupted ?? code ?? (signal ? 128 + constants.signals[signal] : 1)
      );
    });
  });
}

try {
  process.exitCode = await run();
} catch (error) {
  if (interrupted === undefined)
    console.error(
      error instanceof Error
        ? error.message
        : "Could not launch OpenDART command."
    );
  process.exitCode = interrupted ?? 1;
}
