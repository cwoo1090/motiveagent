import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const composeProject = `open-instinct-${createHash("sha256")
  .update(repositoryRoot)
  .digest("hex")
  .slice(0, 12)}`;
const composeArguments = (...args: string[]) => [
  "compose",
  "--project-name",
  composeProject,
  ...args,
];

// oxlint-disable-next-line eslint/no-restricted-properties -- the development supervisor must forward the caller's environment to its child processes
const inheritedEnvironment = { ...process.env };

function developmentEnvironment(port: string) {
  const localDatabaseUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/open_instinct`;
  return {
    ...inheritedEnvironment,
    ...localMarketQuoteEnvironment(),
    DATABASE_URL: localDatabaseUrl,
    DATABASE_URL_UNPOOLED: localDatabaseUrl,
  };
}

function localMarketQuoteEnvironment() {
  const service = inheritedEnvironment.MARKET_QUOTE_KEYCHAIN_SERVICE;
  if (!service || process.platform !== "darwin") return {};

  try {
    const encoded = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-a", "local", "-s", service, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }
    );
    const credentials: unknown = JSON.parse(
      Buffer.from(encoded.trim(), "base64").toString("utf8")
    );
    return z
      .object({
        MARKET_QUOTE_GATEWAY_URL: z.url(),
        MARKET_QUOTE_GATEWAY_TOKEN: z.string().min(1),
        MARKET_QUOTE_CLIENT_ID: z.string().min(1),
        MARKET_QUOTE_CLIENT_SECRET: z.string().min(1),
      })
      .parse(credentials);
  } catch {
    throw new Error(
      "Could not load the local Toss quote credentials from Keychain."
    );
  }
}

async function resolvePostgresPort() {
  const output = await runForOutput(
    "docker",
    composeArguments("port", "postgres", "5432")
  );
  if (output === undefined) return undefined;
  const port = /:(\d+)$/.exec(output.trim())?.[1];
  if (!port) {
    throw new Error("Could not resolve the local PostgreSQL port.");
  }
  return port;
}

let activeChild: ChildProcess | undefined;
let localEve: ChildProcess | undefined;
let composeAttempted = false;
let shutdownSignal: NodeJS.Signals | undefined;

function interrupt(child: ChildProcess, signal: NodeJS.Signals) {
  const childPid = child.pid;
  try {
    if (process.platform === "win32") {
      child.kill(signal);
      return;
    }

    if (childPid === undefined) {
      throw new Error(
        "Cannot forward a signal before the child process starts."
      );
    }
    process.kill(-childPid, signal);
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "ESRCH")
    ) {
      console.error(
        `Failed to forward ${signal} to ${String(childPid)}:`,
        error
      );
      process.exitCode = 1;
    }
  }
}

const shutdownSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
for (const signal of shutdownSignals) {
  process.on(signal, () => {
    if (shutdownSignal === undefined) {
      shutdownSignal = signal;
      if (localEve) interrupt(localEve, signal);
      if (activeChild !== undefined) {
        interrupt(activeChild, signal);
      }
    }
  });
}

async function run(
  command: string,
  args: string[],
  {
    allowInterruption = false,
    env = inheritedEnvironment,
  }: {
    allowInterruption?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {}
) {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    detached: process.platform !== "win32",
    env,
    stdio: "inherit",
  });
  activeChild = child;

  try {
    const code = await childExitCode(child);

    if (code !== 0 && !(allowInterruption && shutdownSignal !== undefined)) {
      throw new Error(
        `${command} ${args.join(" ")} exited with ${String(code)}`
      );
    }

    return code === 0 && shutdownSignal === undefined;
  } finally {
    if (activeChild === child) {
      activeChild = undefined;
    }
  }
}

async function runForOutput(command: string, args: string[]) {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    detached: process.platform !== "win32",
    env: inheritedEnvironment,
    stdio: ["inherit", "pipe", "inherit"],
  });
  activeChild = child;
  child.stdout.setEncoding("utf8");
  let output = "";
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });

  try {
    const code = await childExitCode(child);
    if (code !== 0 && shutdownSignal === undefined) {
      throw new Error(
        `${command} ${args.join(" ")} exited with ${String(code)}`
      );
    }
    return shutdownSignal === undefined ? output : undefined;
  } finally {
    if (activeChild === child) {
      activeChild = undefined;
    }
  }
}

function childExitCode(child: ChildProcess) {
  return new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
}

async function supervisePersonalMemoryWorker(
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal
) {
  const stopping = () => signal.aborted;
  let outageBeganAt = Date.now();
  /* oxlint-disable eslint/no-await-in-loop -- Supervise one worker process at a time, with bounded restart backoff. */
  while (!stopping()) {
    const startedAt = Date.now();
    const worker = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/dev-personal-memory.ts"],
      {
        cwd: repositoryRoot,
        detached: process.platform !== "win32",
        env: { ...environment, NODE_ENV: "development" },
        stdio: "inherit",
      }
    );
    const stopGroup = () => {
      if (worker.pid !== undefined) interrupt(worker, "SIGTERM");
    };
    signal.addEventListener("abort", stopGroup, { once: true });
    try {
      await childExitCode(worker).catch(() => null);
    } finally {
      signal.removeEventListener("abort", stopGroup);
      // Also stop loader children if the worker itself crashed.
      stopGroup();
    }
    if (stopping()) return;
    const now = Date.now();
    if (now - startedAt >= 60_000) outageBeganAt = now;
    const retryMs = Math.max(1_000, Math.min(30_000, now - outageBeganAt));
    console.warn(
      `[personal-memory] development worker exited; restarting in ${String(retryMs)}ms`
    );
    await delay(retryMs, undefined, { signal }).catch(() => undefined);
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

async function startWebChat(
  environment: NodeJS.ProcessEnv,
  withMemory: boolean,
  nextArgs: string[]
) {
  const start = async (env: NodeJS.ProcessEnv) => {
    const memoryStop = new AbortController();
    const memoryStopped = withMemory
      ? supervisePersonalMemoryWorker(env, memoryStop.signal)
      : undefined;
    try {
      await run("pnpm", ["dev:app", ...nextArgs], {
        allowInterruption: true,
        env,
      });
    } finally {
      memoryStop.abort();
      await memoryStopped;
    }
  };
  if (!resume || environment.EVE_BASE_URL) return start(environment);

  // withEve's implicit dev server leaves old conversations dormant. Ask the
  // local Workflow World to resume them, then pass its bound port to clients.
  const eve = spawn(
    "pnpm",
    [
      "exec",
      "eve",
      "dev",
      "--no-ui",
      "--resume",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ],
    {
      cwd: repositoryRoot,
      env: { ...environment, NODE_ENV: "development" },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "inherit"],
    }
  );
  localEve = eve;
  const lines = createInterface({ input: eve.stdout });
  const closed = childExitCode(eve);
  const stopped = closed.then((code) => {
    if (!shutdownSignal)
      throw new Error(`Resumable Eve server exited (code ${String(code)}).`);
    return null;
  });
  let timeout: NodeJS.Timeout | undefined;
  let application: Promise<void> | undefined;
  try {
    const ready = new Promise<string>((resolve, reject) => {
      timeout = setTimeout(() => {
        reject(new Error("Timed out waiting for the local Eve server."));
      }, 180_000);
      lines.on("line", (line: string) => {
        console.info(line);
        const match =
          /server listening at (http:\/\/(?:127\.0\.0\.1|localhost):\d+)\/?$/iu.exec(
            stripVTControlCharacters(line).trim()
          );
        if (match?.[1]) resolve(match[1]);
      });
    });
    const origin = await Promise.race([ready, stopped]);
    if (!origin || shutdownSignal) return;
    application = start({ ...environment, EVE_BASE_URL: origin });
    await Promise.race([application, stopped]);
  } finally {
    clearTimeout(timeout);
    interrupt(eve, "SIGTERM");
    if (activeChild) interrupt(activeChild, "SIGTERM");
    await Promise.allSettled([closed, application]);
    lines.close();
    localEve = undefined;
  }
}

function requireKernelApiKey() {
  if (inheritedEnvironment.KERNEL_API_KEY?.trim()) return;

  throw new Error(
    [
      "KERNEL_API_KEY is required for manual local development.",
      "For the simplest setup, use the Deploy with Vercel button in README.md; its Kernel Marketplace integration supplies the credentials automatically.",
      "For an existing linked Vercel project, run pnpm exec vercel integration add kernel --plan FREE.",
      "Otherwise create a key at https://kernel.sh, set KERNEL_API_KEY in .env.local, and run pnpm dev again.",
    ].join("\n")
  );
}

const [mode, ...nextArgs] = process.argv.slice(2);
const externalDatabase = mode === "--app-resume";
const resume = externalDatabase || mode === "--resume";
try {
  requireKernelApiKey();
  if (externalDatabase) {
    await startWebChat(inheritedEnvironment, false, nextArgs);
  } else {
    composeAttempted = true;
    let shouldContinue = await run(
      "docker",
      composeArguments("up", "--detach", "--wait"),
      { allowInterruption: true }
    );
    if (shouldContinue) {
      const port = await resolvePostgresPort();
      if (port !== undefined) {
        const environment = developmentEnvironment(port);
        shouldContinue = await run("pnpm", ["db:migrate"], {
          allowInterruption: true,
          env: environment,
        });
        if (shouldContinue)
          await startWebChat(environment, true, resume ? nextArgs : []);
      }
    }
  }
} finally {
  if (composeAttempted) {
    await run("docker", composeArguments("down"));
  }
}
