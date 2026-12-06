import type { SessionStreamEvent } from "eve/client";
import { useMemo } from "react";
import {
  chatUsageSnapshot,
  summarizeChatUsage,
} from "../../../_lib/chat-usage";
import type { ChatUsage } from "@shared/chat/schema";

export function useChatUsage({
  events,
  historyComplete,
  initialUsage,
}: {
  readonly events: readonly SessionStreamEvent[];
  readonly historyComplete: boolean;
  readonly initialUsage?: ChatUsage;
}) {
  const measuredUsage = useMemo(() => summarizeChatUsage(events), [events]);
  return useMemo(
    () => chatUsageSnapshot(measuredUsage, initialUsage, historyComplete),
    [historyComplete, initialUsage, measuredUsage]
  );
}
