import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";
import { calls } from "eve/events";
import {
  comparisonTable,
  comparisonImage,
  comparisonPresentation,
  issuedComparisonImage,
} from "@shared/chat/comparison-image/contract";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { webChatMarketPrincipal } from "@agent/lib/market-quotes/webchat-principal";
export const calculatedTable = z.object({ table: comparisonTable });
const calculated = z.object({
  status: z.literal("ok"),
  result: calculatedTable,
});
export function canPrepareComparisonImage(context: DynamicContext) {
  if (!context.turn || !comparisonPrincipal(context)) return false;
  const completed = calls(context.view, {
    kind: "tool",
    turnId: context.turn.id,
  });
  return !completed.some(issuedComparisonImage);
}

// Reuse recognized table receipts when present. The image tool also accepts
// verified rows directly, including when the original source is prose.
export function latestComparisonTable(context: DynamicContext) {
  if (!context.turn) return undefined;
  const last = calls(context.view, {
    kind: "tool",
    turnId: context.turn.id,
  }).findLast(
    (c) =>
      c.outcome === "completed" &&
      [
        "run_python",
        "prepare_comparison_image",
        "import_public_table",
      ].includes(c.name)
  );
  if (!last || issuedComparisonImage(last)) return undefined;
  if (last.name === "import_public_table") {
    const table = z
      .object({
        status: z.literal("available"),
        rows: z.array(z.array(z.string())).min(3).max(21),
      })
      .safeParse(last.output).data;
    return (
      table &&
      comparisonTable.safeParse({
        columns: table.rows[0],
        rows: table.rows.slice(1),
      }).data
    );
  }
  return last.name === "run_python"
    ? calculated.safeParse(last.output).data?.result.table
    : undefined;
}

// A ready table needs only a short choice in the existing final call. Its column
// headers and rows already carry the figures, units and period from the calculation.
export function comparisonChoices(data: z.infer<typeof comparisonTable>) {
  const choices = ["table"];
  if (
    data.columns.length === 2 &&
    comparisonImage.safeParse({ data, kind: "bar", title: data.columns[1] })
      .success
  ) {
    choices.push("bar", ...data.rows.map((r) => "bar:" + String(r[0])));
  }
  for (const kind of comparisonPresentation.shape.kind.options) {
    if (
      kind !== "bar" &&
      kind !== "table" &&
      comparisonImage.safeParse({
        data,
        kind,
        title: data.title ?? data.columns[1],
      }).success
    )
      choices.push(kind);
  }
  return z.enum(choices);
}
export function selectedComparison(
  choice: string,
  data: z.infer<typeof comparisonTable>
) {
  return {
    kind: comparisonPresentation.shape.kind.parse(
      choice.startsWith("bar:") ? "bar" : choice
    ),
    title: data.title ?? data.columns.slice(1).join(" · ").slice(0, 96),
    ...(choice.startsWith("bar:") && { focus: choice.slice(4) }),
  };
}
export function comparisonPrincipal(
  context: Parameters<typeof webChatMarketPrincipal>[0]
) {
  if (context.channel.kind === "channel:telegram")
    return invitedTelegramPrincipal(context);
  const principal = webChatMarketPrincipal(context);
  if (!principal) return null;
  if (
    principal.attributes.conversationChannel !== "telegram" &&
    !principal.principalId.startsWith("telegram:")
  )
    return principal;
  return context.channel.kind === "channel:chat-task" &&
    principal.authenticator === "chat-task-worker" &&
    principal.attributes.conversationChannel === "telegram" &&
    /^telegram:[1-9]\d{0,15}$/u.test(principal.principalId) &&
    principal.attributes.workspaceId ===
      accessScopeForUser(principal.principalId).workspaceId
    ? principal
    : null;
}

export function sameComparisonTurn(
  expected: DynamicContext,
  live: ToolContext
) {
  const caller = comparisonPrincipal(expected),
    current = comparisonPrincipal(live);
  return Boolean(
    caller &&
    current &&
    caller.principalId === current.principalId &&
    caller.attributes.workspaceId === current.attributes.workspaceId &&
    caller.attributes.chatTaskRevision ===
      current.attributes.chatTaskRevision &&
    expected.session.id === live.session.id &&
    expected.turn?.id === live.session.turn.id
  );
}
