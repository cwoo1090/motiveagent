export function isMotiveChatChannel(kind: string) {
  return kind === "channel:eve" || kind === "channel:telegram";
}
