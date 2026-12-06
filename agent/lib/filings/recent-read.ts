import { calls, deliveries, turns, type SessionView } from "eve/events";
import { documentReadByCall } from "./filing-evidence";

// One turn of reader availability after this user's genuine source read.
// Do not grant a default receipt or replay any passages into unrelated turns.
export function previousTurnReadFiling(
  view: SessionView,
  currentTurnId: string,
  principalId: string
) {
  const [prior, current] = turns(view).slice(-2);
  if (current?.turnId !== currentTurnId || prior?.outcome !== "completed")
    return false;
  const inputs = deliveries(view, { turnId: prior.turnId });
  if (
    !inputs.length ||
    !inputs.every(
      ({ source, principal }) =>
        source &&
        "channel" in source &&
        source.channel ===
          (principalId.startsWith("telegram:")
            ? "channel:telegram"
            : "channel:eve") &&
        !source.hook &&
        !source.scheduleId &&
        principal?.type === "user" &&
        principal.id === principalId
    )
  )
    return false;
  return calls(view, { turnId: prior.turnId, kind: "tool" }).some(
    (call) => documentReadByCall(call) !== null
  );
}
