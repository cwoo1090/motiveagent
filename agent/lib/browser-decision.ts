import type { SessionReader } from "eve/sessions";
import {
  browserInputLifetimeMs,
  browserInputQuestionTitle,
} from "@shared/browser/live-view";

const prefix = "browser-decision-done-";
export function browserDecisionDone(id: string) {
  return { id: prefix + id, label: "직접 선택 완료" };
}

// Inspect the moment of the answer, including already settled requests.
// Unaddressed chat text must never choose between two pending browsers.
export async function browserDecisionQuestion(
  reader: SessionReader,
  id: string,
  signal: AbortSignal
) {
  const cutoff = Date.now() - browserInputLifetimeMs;
  let size = 48;
  let lastStart: number | undefined;
  for (;;) {
    let start: number | undefined;
    let firstAt = Infinity;
    const open = new Map<string, string>();
    let found:
      | { interactionId: string; unique: boolean; open: boolean }
      | undefined;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Expand to the full handoff lifetime before deciding.
    for await (const event of reader.stream({
      startIndex: -size,
      follow: false,
      signal,
    })) {
      start ??= event.meta.position.line;
      const at = Date.parse(event.meta.at);
      firstAt = Math.min(firstAt, at);
      if (at < cutoff) continue;
      if (event.type === "interaction.opened") {
        const { origin, request, interactionId } = event.data;
        if (
          origin?.call?.name !== "run_browser" ||
          request.kind !== "question" ||
          request.title !== browserInputQuestionTitle
        )
          continue;
        const marker = request.options?.find((o) => o.id.startsWith(prefix));
        if (!marker) continue;
        open.set(interactionId, marker.id);
        if (marker.id === browserDecisionDone(id).id)
          found = { interactionId, unique: false, open: true };
      }
      if (event.type === "interaction.settled") {
        if (found?.interactionId === event.data.interactionId)
          found = { ...found, unique: open.size === 1, open: false };
        open.delete(event.data.interactionId);
      }
    }
    if (
      start === undefined ||
      start === 0 ||
      start === lastStart ||
      firstAt <= cutoff
    ) {
      if (found?.open) found.unique = open.size === 1;
      return found;
    }
    lastStart = start;
    size *= 2;
  }
}
