import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  buildChartSnapshot,
  chartSnapshot,
  type ChartSubmission,
} from "./contract.ts";

function directory() {
  return join(homedir(), ".local", "state", "openinstinct", "telegram-charts");
}

export async function saveTelegramChart(input: ChartSubmission) {
  const snapshot = buildChartSnapshot(input);
  const dir = directory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const temporary = join(dir, `.${id}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(snapshot));
    // Publish an already-complete file, without replacing an existing chart.
    await link(temporary, join(dir, `${id}.json`));
  } finally {
    await file.close();
    await unlink(temporary);
  }
  return id;
}

export async function readTelegramChartSnapshot(id: string) {
  if (id !== id.toLowerCase() || !z.uuidv4().safeParse(id).success) return null;
  try {
    const json = await readFile(join(directory(), `${id}.json`), "utf8");
    return chartSnapshot.parse(JSON.parse(json));
  } catch (error) {
    if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success)
      return null;
    throw error;
  }
}
