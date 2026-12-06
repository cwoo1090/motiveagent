import type { ChatUsage } from "@shared/chat/schema";

export { combineChatUsage, summarizeChatUsage } from "@shared/chat/usage";

export function formatChatUsage(usage: ChatUsage) {
  const tokens = usage.inputTokens + usage.outputTokens;
  const tokenLabel = `${new Intl.NumberFormat("en", {
    notation: tokens >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(tokens)} tokens`;

  if (usage.costUsd === null) return tokenLabel;

  const costLabel = new Intl.NumberFormat("en-US", {
    currency: "USD",
    maximumFractionDigits: usage.costUsd < 0.01 ? 4 : 2,
    minimumFractionDigits: 2,
    style: "currency",
  }).format(usage.costUsd);

  return `${tokenLabel} · ${costLabel}`;
}

/** A paged window cannot replace a saved total, even when it contains more tokens. */
export function chatUsageSnapshot(
  measured: ChatUsage,
  initial: ChatUsage | undefined,
  historyComplete: boolean
) {
  if (historyComplete) return { usage: measured, label: "Usage" };
  return initial === undefined
    ? { usage: measured, label: "Loaded usage" }
    : { usage: initial, label: "Saved usage" };
}
