import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SUPERVISOR_TEST_TIMEOUT_MS,
  waitForSupervisorClose,
  waitForSupervisorLogEntry,
} from "./helpers/supervisor-process";

const temporaryDirectories: string[] = [];
const supervisorTestOptions = { timeout: SUPERVISOR_TEST_TIMEOUT_MS };

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    })
  );
});

describe("local development", supervisorTestOptions, () => {
  it("owns the PostgreSQL lifecycle around the application process", async () => {
    const [compose, developmentScript, packageManifestSource] =
      await Promise.all([
        readFile(new URL("../compose.yaml", import.meta.url), "utf8"),
        readFile(new URL("../scripts/dev.ts", import.meta.url), "utf8"),
        readFile(new URL("../package.json", import.meta.url), "utf8"),
      ]);
    const packageManifest = z
      .object({ scripts: z.object({ dev: z.string() }) })
      .parse(JSON.parse(packageManifestSource));

    expect(packageManifest.scripts.dev).toBe(
      "node --env-file-if-exists=.env.local scripts/dev.ts"
    );
    expect(compose).toContain("image: postgres:17-alpine");
    expect(compose).toContain('"127.0.0.1::5432"');
    expect(compose).toContain("postgres-data:/var/lib/postgresql/data");
    expect(compose).toContain("pg_isready -U postgres -d open_instinct");

    const start = developmentScript.indexOf(
      'composeArguments("up", "--detach", "--wait")'
    );
    const port = developmentScript.indexOf(
      'composeArguments("port", "postgres", "5432")'
    );
    const migrate = developmentScript.indexOf('["db:migrate"]');
    const application = developmentScript.indexOf(
      "await startWebChat(environment"
    );
    const stop = developmentScript.indexOf('composeArguments("down")');

    expect(start).toBeGreaterThan(-1);
    expect(port).toBeGreaterThan(-1);
    expect(migrate).toBeGreaterThan(start);
    expect(application).toBeGreaterThan(migrate);
    expect(stop).toBeGreaterThan(application);
    expect(developmentScript).toContain('createHash("sha256")');
    expect(developmentScript).toContain("DATABASE_URL: localDatabaseUrl");
    expect(developmentScript).toContain(
      "DATABASE_URL_UNPOOLED: localDatabaseUrl"
    );
  });

  it("tears Compose down when interrupted during startup", async () => {
    const result = await interruptDuringStartup();

    expect(result.code).toBe(0);
    expectIsolatedLifecycle(result.commands);
  });

  it("rejects a missing Kernel key before starting Docker", async () => {
    const result = await runWithoutKernelApiKey();

    expect(result.code).toBe(1);
    expect(result.commands).toBe("");
    expect(result.stderr).toContain(
      "KERNEL_API_KEY is required for manual local development."
    );
    expect(result.stderr).toContain(
      "Deploy with Vercel button in README.md; its Kernel Marketplace integration supplies the credentials automatically."
    );
    expect(result.stderr).toContain(
      "pnpm exec vercel integration add kernel --plan FREE"
    );
    expect(result.stderr).toContain("create a key at https://kernel.sh");
  });

  it("does not advance when interrupted startup exits cleanly", async () => {
    const result = await interruptDuringStartup({ DEV_STARTUP_EXIT: "0" });

    expect(result.code).toBe(0);
    expectIsolatedLifecycle(result.commands);
  });

  it("tears Compose down when interrupted during port discovery", async () => {
    const result = await interruptDuringStartup({ DEV_BLOCK_ACTION: "port" });

    expect(result.code).toBe(0);
    const lines = result.commands.trim().split("\n");
    const project = projectFromComposeCommand(lines[0]);
    expect(lines).toEqual([
      `compose --project-name ${project} up --detach --wait`,
      `compose --project-name ${project} port postgres 5432`,
      `compose --project-name ${project} down`,
    ]);
  });

  it("reports teardown failure after an interruption", async () => {
    const result = await interruptDuringStartup({ DEV_DOWN_EXIT: "1" });

    expect(result.code).toBe(1);
    expectIsolatedLifecycle(result.commands);
  });

  it("passes the assigned PostgreSQL port to migrations and the app", async () => {
    const result = await runSuccessfulSupervisor();

    expect(result.code).toBe(0);
    const lines = result.commands.trim().split("\n");
    const project = projectFromComposeCommand(lines[0]);
    expect(lines).toEqual([
      `compose --project-name ${project} up --detach --wait`,
      `compose --project-name ${project} port postgres 5432`,
      "pnpm db:migrate postgresql://postgres:postgres@127.0.0.1:49152/open_instinct",
      "pnpm dev:app postgresql://postgres:postgres@127.0.0.1:49152/open_instinct",
      `compose --project-name ${project} down`,
    ]);
  });

  it("resumes Eve on loopback and shares the bound address with Next and the memory worker", async () => {
    const result = await runSuccessfulSupervisor(true, ["--resume"]);
    expect(result.code).toBe(0);
    const commands = result.commands.trim().split("\n");
    expect(commands).toContain(
      "eve exec eve dev --no-ui --resume --host 127.0.0.1 --port 0"
    );
    expect(commands).toContain("web origin http://127.0.0.1:54678");
    expect(commands).toContain("memory origin http://127.0.0.1:54678");
    expect(commands).toContain("eve stopped");
    expect(commands.at(-1)).toMatch(/ down$/u);
  });

  it("uses an externally managed Eve and database and passes the web server arguments through", async () => {
    const result = await runSuccessfulSupervisor(
      false,
      ["--app-resume", "--port", "3917"],
      "http://127.0.0.1:8081"
    );
    expect(result.code).toBe(0);
    expect(result.commands.trim().split("\n")).toEqual([
      "pnpm dev:app --port 3917 postgresql://postgres:postgres@127.0.0.1:49153/example",
      "web origin http://127.0.0.1:8081",
    ]);
  });

  it("keeps the application alive when the memory worker crashes, restarts it, and stops it before teardown", async () => {
    const result = await runSuccessfulSupervisor(true);
    expect(result.code).toBe(0);
    const events = result.commands.trim().split("\n");
    expect(events).toContain("memory crashed");
    expect(events).toContain("memory restarted");
    expect(events).toContain("app completed after restart");
    expect(events).toContain("memory stopped");
    expect(events.indexOf("memory stopped")).toBeLessThan(events.length - 1);
    expect(events.at(-1)).toMatch(/ down$/u);
  });
});

function expectIsolatedLifecycle(commands: string) {
  const lines = commands.trim().split("\n");
  const project = projectFromComposeCommand(lines[0]);
  expect(lines).toEqual([
    `compose --project-name ${project} up --detach --wait`,
    `compose --project-name ${project} down`,
  ]);
}

function projectFromComposeCommand(command: string | undefined) {
  const project = command?.match(
    /^compose --project-name (open-instinct-[a-f0-9]{12}) /
  )?.[1];
  if (!project) {
    throw new Error(`Missing Compose project in: ${String(command)}`);
  }
  return project;
}

async function interruptDuringStartup(
  environment: Record<string, string> = {}
) {
  const directory = await mkdtemp(join(tmpdir(), "open-instinct-dev-"));
  temporaryDirectories.push(directory);
  const logPath = join(directory, "commands.log");
  const dockerPath = join(directory, "docker");
  const pnpmPath = join(directory, "pnpm");
  await Promise.all([
    writeFile(
      dockerPath,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$DEV_SUPERVISOR_LOG"
if [ "$4" = "\${DEV_BLOCK_ACTION:-up}" ]; then
  trap 'exit "\${DEV_STARTUP_EXIT:-130}"' INT TERM HUP
  while true; do /bin/sleep 0.1; done
fi
if [ "$4" = "port" ]; then
  printf '127.0.0.1:49152\n'
fi
if [ "$4" = "down" ]; then
  exit "\${DEV_DOWN_EXIT:-0}"
fi
`
    ),
    writeFile(
      pnpmPath,
      `#!/bin/sh
printf 'pnpm %s\\n' "$*" >> "$DEV_SUPERVISOR_LOG"
`
    ),
  ]);
  await Promise.all([chmod(dockerPath, 0o755), chmod(pnpmPath, 0o755)]);

  const supervisor = spawn(
    process.execPath,
    [new URL("../scripts/dev.ts", import.meta.url).pathname],
    {
      env: {
        DEV_SUPERVISOR_LOG: logPath,
        KERNEL_API_KEY: "test-kernel-key",
        NODE_ENV: "test",
        PATH: directory,
        ...environment,
      },
      stdio: "ignore",
    }
  );

  const exitCode = waitForSupervisorClose(supervisor);
  await waitForSupervisorLogEntry(
    logPath,
    environment.DEV_BLOCK_ACTION === "port"
      ? " port postgres 5432"
      : " up --detach --wait"
  );
  supervisor.kill("SIGINT");

  return {
    code: await exitCode,
    commands: await readFile(logPath, "utf8"),
  };
}

async function runSuccessfulSupervisor(
  crashFirstMemoryWorker = false,
  launchArgs: string[] = [],
  externalOrigin?: string
) {
  const directory = await mkdtemp(join(tmpdir(), "open-instinct-dev-"));
  temporaryDirectories.push(directory);
  const logPath = join(directory, "commands.log");
  const dockerPath = join(directory, "docker");
  const pnpmPath = join(directory, "pnpm");
  const workerProbe = join(directory, "worker-probe.mjs");
  if (crashFirstMemoryWorker) {
    await writeFile(
      workerProbe,
      `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
if (process.argv[1]?.endsWith("dev-personal-memory.ts")) {
  const log = process.env.DEV_SUPERVISOR_LOG;
  if (process.env.EVE_BASE_URL) appendFileSync(log, "memory origin " + process.env.EVE_BASE_URL + "\\n");
  if (!existsSync(log + ".crashed")) {
    writeFileSync(log + ".crashed", "");
    appendFileSync(log, "memory crashed\\n");
    process.exit(17);
  }
  process.on("SIGTERM", () => { appendFileSync(log, "memory stopped\\n"); process.exit(0); });
  appendFileSync(log, "memory restarted\\n");
  writeFileSync(log + ".ready", "");
  await new Promise(() => setInterval(() => {}, 1000));
}
`
    );
  }
  await Promise.all([
    writeFile(
      dockerPath,
      `#!/bin/sh
printf '%s\n' "$*" >> "$DEV_SUPERVISOR_LOG"
if [ "$4" = "port" ]; then
  printf '127.0.0.1:49152\n'
fi
`
    ),
    writeFile(
      pnpmPath,
      `#!/bin/sh
if [ "$1" = "exec" ] && [ "$2" = "eve" ]; then
  trap 'printf "eve stopped\n" >> "$DEV_SUPERVISOR_LOG"; exit 0' INT TERM HUP
  printf 'eve %s\n' "$*" >> "$DEV_SUPERVISOR_LOG"
  printf '[dev] server listening at http://127.0.0.1:54678\n'
  while true; do /bin/sleep 0.05; done
fi
printf 'pnpm %s %s\n' "$*" "$DATABASE_URL" >> "$DEV_SUPERVISOR_LOG"
if [ "$1" = "dev:app" ] && [ -n "$EVE_BASE_URL" ]; then
  printf 'web origin %s\n' "$EVE_BASE_URL" >> "$DEV_SUPERVISOR_LOG"
fi
if [ "$1" = "dev:app" ] && [ -n "$NODE_OPTIONS" ]; then
  i=0
  while [ ! -f "$DEV_SUPERVISOR_LOG.ready" ] && [ "$i" -lt 80 ]; do
    /bin/sleep 0.05
    i=$((i+1))
  done
  [ -f "$DEV_SUPERVISOR_LOG.ready" ] || exit 62
  printf 'app completed after restart\n' >> "$DEV_SUPERVISOR_LOG"
fi
`
    ),
  ]);
  await Promise.all([chmod(dockerPath, 0o755), chmod(pnpmPath, 0o755)]);

  const supervisor = spawn(
    process.execPath,
    [new URL("../scripts/dev.ts", import.meta.url).pathname, ...launchArgs],
    {
      env: {
        DEV_SUPERVISOR_LOG: logPath,
        KERNEL_API_KEY: "test-kernel-key",
        ...(externalOrigin && {
          EVE_BASE_URL: externalOrigin,
          DATABASE_URL:
            "postgresql://postgres:postgres@127.0.0.1:49153/example",
        }),
        NODE_ENV: "test",
        PATH: directory,
        ...(crashFirstMemoryWorker && {
          NODE_OPTIONS: `--import=${workerProbe}`,
        }),
      },
      stdio: "ignore",
    }
  );
  const exitCode = waitForSupervisorClose(supervisor);

  return {
    code: await exitCode,
    commands: await readFile(logPath, "utf8"),
  };
}

async function runWithoutKernelApiKey() {
  const directory = await mkdtemp(join(tmpdir(), "open-instinct-dev-"));
  temporaryDirectories.push(directory);
  const logPath = join(directory, "commands.log");
  const dockerPath = join(directory, "docker");
  await writeFile(
    dockerPath,
    `#!/bin/sh
printf '%s\n' "$*" >> "$DEV_SUPERVISOR_LOG"
`
  );
  await chmod(dockerPath, 0o755);

  const supervisor = spawn(
    process.execPath,
    [new URL("../scripts/dev.ts", import.meta.url).pathname],
    {
      env: {
        DEV_SUPERVISOR_LOG: logPath,
        NODE_ENV: "test",
        PATH: directory,
      },
      stdio: ["ignore", "ignore", "pipe"],
    }
  );
  supervisor.stderr.setEncoding("utf8");
  let stderr = "";
  supervisor.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exitCode = waitForSupervisorClose(supervisor);

  return {
    code: await exitCode,
    commands: await readFile(logPath, "utf8").catch(() => ""),
    stderr,
  };
}
