import type { SessionStreamEvent } from "eve/client";
import type { JsonValue } from "eve/events";
import { z } from "zod";
import { chatUsageSchema, type ChatUsage } from "./schema";

export const meteredSearchTools: ReadonlySet<string> = new Set([
  "exa_search",
  "openrouter_web_search",
]);

const meteredSearchOutput = z.object({ searchUsage: chatUsageSchema });

export function readSearchUsage(output: JsonValue | undefined): ChatUsage {
  const parsed = meteredSearchOutput.safeParse(output);
  return parsed.success
    ? parsed.data.searchUsage
    : { costUsd: null, inputTokens: 0, outputTokens: 0 };
}

export function summarizeChatUsage(
  events: readonly SessionStreamEvent[]
): ChatUsage {
  const searchCalls = new Set<string>();
  const searchUsage = new Map<string, ChatUsage>();
  const nativeCalls = new Set<string>();
  const records: ChatUsage[] = [];
  for (const event of events) {
    if (event.type === "usage.recorded") {
      const { owner, usage } = event.data;
      if (owner && "callId" in owner) nativeCalls.add(owner.callId);
      records.push({
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: usage.costUsd ?? null,
      });
    } else if (event.type === "call.requested") {
      const { capability, callId, inputError } = event.data;
      if (
        capability.kind === "tool" &&
        meteredSearchTools.has(capability.name) &&
        !inputError
      )
        searchCalls.add(callId);
    } else if (
      event.type === "call.settled" &&
      searchCalls.has(event.data.callId) &&
      event.data.outcome !== "rejected"
    ) {
      searchUsage.set(event.data.callId, readSearchUsage(event.data.output));
    }
  }
  for (const [callId, measured] of searchUsage) {
    if (!nativeCalls.has(callId)) records.push(measured);
  }
  const totals = combineChatUsage(records);
  // A missing bill on an attempted request is unknown even if the provider
  // supplied no token counts. Older stored search results also lack this data.
  if (records.some((record) => record.costUsd === null)) totals.costUsd = null;
  return totals;
}

export function combineChatUsage(usages: readonly ChatUsage[]): ChatUsage {
  let costUsd = 0;
  let hasMeasuredCost = false;
  let hasUnmeasuredUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;

  for (const usage of usages) {
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;

    if (usage.costUsd === null) {
      hasUnmeasuredUsage ||= usage.inputTokens + usage.outputTokens > 0;
    } else {
      costUsd += usage.costUsd;
      hasMeasuredCost = true;
    }
  }

  return {
    costUsd: hasMeasuredCost && !hasUnmeasuredUsage ? costUsd : null,
    inputTokens,
    outputTokens,
  };
}
