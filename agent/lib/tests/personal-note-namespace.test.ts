import { join } from "node:path";
import { defaultNamespace } from "eve/memory";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const first = "m007-11111111-aaaa-4eee-8000-111111111111";
const second = "m009-22222222-aaaa-4eee-8000-222222222222";
const root = "/tmp/motive-main";
const slot = (appRoot: string) => ({
  appRoot,
  node: "__root__",
  slot: "notes",
});
const built = (checkout: string, id: string) =>
  slot(join(checkout, ".eve", "dev-runtime", "snapshots", id, "source"));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("DATABASE_URL", "postgresql://fixture:fixture@127.0.0.1:1/scope");
  vi.stubEnv("KERNEL_API_KEY", "unused-by-namespace-test");
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("VERCEL_PROJECT_ID", undefined);
  vi.stubEnv("VERCEL_TARGET_ENV", undefined);
  vi.stubEnv("MOTIVE_DEV_NOTES_SNAPSHOT_ID", undefined);
});

afterEach(() => vi.unstubAllEnvs());

it("keeps notes under the checkout across real dev snapshot layouts", async () => {
  const { personalNoteNamespace } =
    await import("@agent/lib/personal-note-namespace");
  const expected = defaultNamespace(slot(root));
  expect(personalNoteNamespace(built(root, first))).toBe(expected);
  expect(personalNoteNamespace(built(root, second))).toBe(expected);
  expect(personalNoteNamespace(slot(root))).toBe(expected);
  expect(personalNoteNamespace(built("/tmp/another-motive", first))).not.toBe(
    expected
  );
});

it("can pin one prior snapshot in this checkout for local recovery", async () => {
  vi.stubEnv("MOTIVE_DEV_NOTES_SNAPSHOT_ID", first);
  const { personalNoteNamespace } =
    await import("@agent/lib/personal-note-namespace");
  const old = defaultNamespace(built(root, first));
  expect(personalNoteNamespace(built(root, second))).toBe(old);
  expect(personalNoteNamespace(built("/tmp/other", first))).not.toBe(old);
});

it("rejects a path as a development snapshot pin", async () => {
  vi.stubEnv("MOTIVE_DEV_NOTES_SNAPSHOT_ID", "../another-checkout");
  const configError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  try {
    await expect(import("@agent/lib/personal-note-namespace")).rejects.toThrow(
      /environment variable/iu
    );
  } finally {
    configError.mockRestore();
  }
});

it("keeps Eve's Vercel project, production, and Preview branch partitions", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_fixture");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("MOTIVE_DEV_NOTES_SNAPSHOT_ID", "ignored-on-hosted");
  const { personalNoteNamespace } =
    await import("@agent/lib/personal-note-namespace");
  const context = built(root, first);
  const production = personalNoteNamespace(context);
  expect(production).toBe(defaultNamespace(context));
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", "feature-a");
  const preview = personalNoteNamespace(context);
  expect(preview).toBe(defaultNamespace(context));
  expect(preview).not.toBe(production);
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", "feature-b");
  expect(personalNoteNamespace(context)).not.toBe(preview);
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_other");
  expect(personalNoteNamespace(context)).not.toBe(production);
});
