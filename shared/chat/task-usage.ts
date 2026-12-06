import type { ChatUsage } from "./schema";
import { combineChatUsage } from "./usage";

/** A missing worker snapshot leaves its spend unknown, including for older tasks. */
export function combineChatTaskUsage(
  main: ChatUsage,
  workers: readonly (ChatUsage | null)[]
): ChatUsage {
  if (workers.length === 0) return main;
  const measured = workers.filter((usage) => usage !== null);
  const combined = combineChatUsage([main, ...measured]);
  return main.costUsd !== null &&
    measured.length === workers.length &&
    measured.every((usage) => usage.costUsd !== null)
    ? combined
    : { ...combined, costUsd: null };
}
