import type { LanguageModelMiddleware } from "ai";
import { calls, tasks } from "eve/events";
import type { DynamicModelContext } from "eve";
import { localModelStep } from "@agent/lib/model-step";
import { completedInterviewReply, interviewToolName } from "./reply";

export async function managementInterviewRoute(ctx: DynamicModelContext) {
  const caller = ctx.session.auth.current;
  if (
    ctx.channel.kind !== "channel:telegram" ||
    caller?.authenticator !== "telegram-pilot" ||
    !ctx.turn
  )
    return null;
  // Answering a question or pressing an approval replaces the current request's
  // auth attributes. The selected shortcut belongs to the turn that asked.
  const otherShortcut =
    caller.attributes.telegramDebate === "true" ||
    caller.attributes.telegramBacktest === "true";
  const startedWithOtherShortcut = await ctx.memo(
    ["telegram-research-shortcut", ctx.turn.id],
    () => otherShortcut
  );
  if (
    startedWithOtherShortcut ||
    otherShortcut ||
    calls(ctx.view, { name: "run_backtest", turnId: ctx.turn.id }).length
  )
    return "other-research" as const;
  const company = caller.attributes.interviewCompany;
  // Each explicit company selection owns a fresh task. After that task closes,
  // an older parked interview must not become the active conversation again.
  const latestInterview = tasks(ctx.view).findLast(
    (item) => item.name === interviewToolName
  );
  const task =
    latestInterview?.status === "running" ? latestInterview : undefined;
  // A parked interview can outlive a switch to backtesting. An ordinary
  // follow-up continues that newer work until the user opens another interview.
  if (
    task &&
    !company &&
    calls(ctx.view, { kind: "tool" }).findLast(
      (item) =>
        item.name === "run_backtest" ||
        item.taskId === task.taskId ||
        item.callId === task.callId
    )?.name === "run_backtest"
  )
    return "other-research" as const;
  const last = calls(ctx.view, {
    name: interviewToolName,
    turnId: ctx.turn.id,
  }).at(-1);
  const called = Boolean(last);
  const receipt = completedInterviewReply(ctx.view, ctx.turn.id);
  const awaitingBriefing =
    last?.outcome === "completed" && receipt?.phase === "introduction";
  return company || task || called
    ? {
        company,
        taskId: last?.taskId ?? (company ? undefined : task?.taskId),
        called,
        waiting: Boolean(last && !last.outcome),
        awaitingBriefing,
        receipt,
        failed: Boolean(last?.outcome && last.outcome !== "completed"),
      }
    : null;
}

function requireTool(name: string): LanguageModelMiddleware {
  return {
    transformParams: async ({ params }) =>
      params.tools?.some((tool) => tool.name === name)
        ? { ...params, toolChoice: { type: "tool", toolName: name } }
        : params,
  };
}

const withoutInterview: LanguageModelMiddleware = {
  transformParams: async ({ params }) => ({
    ...params,
    tools: params.tools?.filter((tool) => tool.name !== interviewToolName),
  }),
};

export async function interviewToolChoice(ctx: DynamicModelContext) {
  const route = await managementInterviewRoute(ctx);
  if (route === "other-research") return [withoutInterview];
  if (!route) return [];
  if (route.waiting)
    return [
      {
        wrapStream: ({ doStream, params }) =>
          params.tools?.some((tool) => tool.name === "eve__task_wait")
            ? Promise.resolve(
                localModelStep({ name: "eve__task_wait", input: {} })
              )
            : doStream(),
      } satisfies LanguageModelMiddleware,
    ];
  if (
    route.receipt?.phase === "evidence" ||
    route.receipt?.phase === "closed" ||
    route.failed
  )
    return [requireTool("send_message")];
  if (!route.company)
    return route.called ? [] : [requireTool(interviewToolName)];
  // Opening a menu selection has fixed steps. Dispatch them locally so a provider
  // round trip cannot hold up either the lookup or the handoff after the greeting.
  const action = !route.called
    ? "open"
    : route.awaitingBriefing && route.taskId
      ? "briefing"
      : undefined;
  const middleware: LanguageModelMiddleware = {
    async wrapStream({ doStream, params }) {
      if (
        action &&
        !params.tools?.some((tool) => tool.name === interviewToolName)
      )
        return doStream();
      const final =
        route.receipt?.phase !== "introduction"
          ? route.receipt?.text
          : undefined;
      return localModelStep(
        action
          ? {
              name: interviewToolName,
              input: {
                action,
                text: "",
                ...(route.taskId && { taskId: route.taskId }),
              },
            }
          : undefined,
        final
      );
    },
  };
  return [middleware];
}
