import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../scripts/with-dart-key.ts", import.meta.url)
);
const sample = "a".repeat(40);
const sentinel = "fixture-only-token";
const project = "12345678-1234-4234-9234-123456789abc";
let root = "";
let repo = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "motive-dart-launch-"));
  repo = join(root, "secrets");
  await mkdir(repo);
  await writeFile(
    join(repo, ".infisical.json"),
    JSON.stringify({ workspaceId: project })
  );
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({
      name: "trading-history",
      scripts: {
        "infisical:machine-auth:run":
          "node scripts/infisical-machine-auth/run.mjs",
      },
    })
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function fakeCli(body: string) {
  await writeFile(join(root, "pnpm"), `#!${process.execPath}\n${body}\n`, {
    mode: 0o700,
  });
}

function launch(overrides: Partial<NodeJS.ProcessEnv> = {}) {
  const inspect = `
    const ok = process.env.DART_API_KEY === "${sample}" &&
      !process.env.INFISICAL_TOKEN && process.env.APP_SETTING === "retained";
    if (ok) process.stdout.write("ready");
    process.exitCode = ok ? 17 : 18;
  `;
  return spawnSync(
    process.execPath,
    [script, "--", process.execPath, "-e", inspect],
    {
      cwd: root,
      env: {
        NODE_ENV: "test",
        PATH: [root, "/usr/bin", "/bin"].join(delimiter),
        MOTIVE_DART_SECRET_REPO: repo,
        INFISICAL_TOKEN: sentinel,
        APP_SETTING: "retained",
        ...overrides,
      },
      encoding: "utf8",
      timeout: 6_000,
    }
  );
}

it("retrieves only the named development secret and forwards the app exit code", async () => {
  const expectedArgs = [
    "--silent",
    "infisical:machine-auth:run",
    "--",
    "infisical",
    "secrets",
    "get",
    "DART_API_KEY",
    "--env=dev",
    "--path=/web",
    `--projectId=${project}`,
    "--plain",
    "--silent",
  ];
  await fakeCli(`
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(${JSON.stringify(expectedArgs)}) ||
        process.env.INFISICAL_TOKEN || process.cwd() !== ${JSON.stringify(await realpath(repo))}) process.exit(1);
    process.stdout.write("${sample}");
    process.stderr.write("${sentinel}");
  `);
  const result = launch();
  expect(result.status).toBe(17);
  expect(result.stdout).toBe("ready");
  expect(result.stderr).toBe("");
});

it("uses a server-supplied key without opening an Infisical checkout", () => {
  const result = launch({
    DART_API_KEY: sample,
    MOTIVE_DART_SECRET_REPO: join(root, "absent"),
  });
  expect(result.status).toBe(17);
  expect(result.stdout).toBe("ready");
  expect(result.stderr).toBe("");
});

it("redacts both streams of a failing secret lookup and never starts the requested command", async () => {
  await fakeCli(
    `process.stdout.write("${sample}");process.stderr.write("${sentinel}");process.exit(1);`
  );
  const result = launch();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Could not load DART_API_KEY");
  expect(result.stderr).not.toContain(sample);
  expect(result.stderr).not.toContain(sentinel);
});

it("rejects an invalid existing credential without revealing it", () => {
  const result = launch({ DART_API_KEY: sentinel });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("40-character");
  expect(result.stderr).not.toContain(sentinel);
});

it("forwards termination to a long-running command and preserves the signal exit code", async () => {
  const child = spawn(
    process.execPath,
    [
      script,
      "--",
      process.execPath,
      "-e",
      [
        "process.on('SIGTERM', () => { process.stdout.write('stopped'); process.exit(0); });",
        "process.stdout.write('ready');",
        "setInterval(() => undefined, 1000);",
      ].join("\n"),
    ],
    {
      env: { DART_API_KEY: sample, NODE_ENV: "test" },
      stdio: ["ignore", "pipe", "ignore"],
    }
  );
  const finished = once(child, "close");
  try {
    await once(child.stdout, "data");
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.kill("SIGTERM");
    expect((await finished)[0]).toBe(143);
    expect(output).toBe("stopped");
  } finally {
    child.kill();
  }
});
