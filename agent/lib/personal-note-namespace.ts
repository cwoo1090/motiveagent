import { createHash } from "node:crypto";
import type { AccessScope } from "@shared/identity/access-scope";
export {
  personalNoteNamespace,
  runtimePersonalNoteNamespace,
} from "@shared/personal-memory/namespace";

// Telegram acknowledges delivery in a channel hook outside Eve's memory provider.
// Both paths use the same deployment namespace and authenticated workspace/user.
export function telegramNoteScopeKey(namespace: string, scope: AccessScope) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "telegram-notes-v1",
        namespace,
        scope.workspaceId,
        scope.userId,
      ])
    )
    .digest("hex");
}
