import { calls, runs, usage, type SessionView } from "eve/events";
import {
  combineChatUsage,
  meteredSearchTools,
  readSearchUsage,
} from "@shared/chat/usage";

/** Eve's projected total includes delegated browser work. Each search is billed separately. */
export function measuredSessionUsage(view: SessionView) {
  const native = usage(view).total;
  const actions = [...runs(view), ...calls(view)].flatMap(
    (action) => action.usage ?? []
  );
  // The projected total sums reported prices even when another run omitted its
  // price. Only call it complete when the attributed runs and calls account for it.
  const allPriced =
    native.costUsd !== undefined &&
    actions.every((record) => record.costUsd !== undefined) &&
    actions.reduce((sum, record) => sum + record.inputTokens, 0) ===
      native.inputTokens &&
    actions.reduce((sum, record) => sum + record.outputTokens, 0) ===
      native.outputTokens;
  const searches = calls(view, { kind: "tool" })
    .filter(
      (call) =>
        meteredSearchTools.has(call.name) &&
        call.outcome &&
        call.outcome !== "rejected" &&
        !call.usage
    )
    .map((call) => readSearchUsage(call.output));
  const result = combineChatUsage([
    {
      inputTokens: native.inputTokens,
      outputTokens: native.outputTokens,
      costUsd: native.costUsd ?? null,
    },
    ...searches,
  ]);
  return allPriced && searches.every((search) => search.costUsd !== null)
    ? result
    : { ...result, costUsd: null };
}
