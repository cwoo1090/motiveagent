import { gateway, wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { defineAgent, defineDynamic, type DynamicModelContext } from "eve";
import { getGatewayModel } from "@db/services/settings";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { openRouterHydrogen } from "@shared/chat/models";
import { openRouterCostMiddleware } from "@agent/lib/openrouter-cost";
import {
  hydrogenContextWindow,
  openRouterMotiveModel,
} from "@agent/lib/motive-model";
import { interviewResearch } from "@agent/lib/management-interview/evidence";
import { directoryIntroduction } from "@agent/lib/management-interview/leadership";
import { localModelStep } from "@agent/lib/model-step";
import { readInterviewOpening } from "./lib/opening";

export default defineAgent({
  tool: false,
  defaultTools: false,
  description:
    "Verify public evidence and identify the responsible executive for the main Motive agent’s shareholder Q&A.",
  model: defineDynamic(async ({ session, turn }: DynamicModelContext) => {
    const caller = session.auth.current ?? session.auth.initiator;
    if (!caller)
      throw new Error(
        "A management interview requires an authenticated workspace."
      );
    const selection = await getGatewayModel(scopeFromPrincipal(caller));
    const useHydrogen = selection === openRouterHydrogen.id;
    const opening = readInterviewOpening(caller);
    const introducing = turn?.input.some(
      (part) =>
        part.kind === "text" && part.text.includes('"phase":"introduction"')
    );
    const structuredReply: LanguageModelMiddleware = {
      async wrapStream({ params, doStream }) {
        if (
          opening &&
          params.toolChoice?.type === "tool" &&
          (params.toolChoice.toolName === "research_leadership" ||
            params.toolChoice.toolName === "research_sources")
        ) {
          return localModelStep({
            name: params.toolChoice.toolName,
            input: {},
          });
        }
        if (
          opening &&
          introducing &&
          params.toolChoice?.type === "tool" &&
          params.toolChoice.toolName === "eve__reply"
        ) {
          const read = params.prompt.findLast(
            (message) => message.role === "tool"
          );
          const source =
            read?.role === "tool"
              ? read.content.find(
                  (part) =>
                    part.type === "tool-result" &&
                    part.toolName === "research_leadership"
                )
              : undefined;
          if (source?.type === "tool-result" && source.output.type === "json") {
            const records = interviewResearch.safeParse(
              source.output.value
            ).data;
            const identity = records && directoryIntroduction(opening, records);
            if (identity)
              return localModelStep({
                name: "eve__reply",
                input: identity,
              });
          }
        }
        return doStream();
      },
      async transformParams({ params }) {
        if (!params.tools?.some((tool) => tool.name === "eve__reply"))
          return params;
        if (opening) {
          const latest = params.prompt.findLastIndex(
            (message) =>
              message.role === "user" &&
              message.content.some(
                (part) =>
                  part.type === "text" && part.text.includes('{"company":')
              )
          );
          const assignment = params.prompt[latest];
          const phaseIs = (phase: string) =>
            assignment?.role === "user" &&
            assignment.content.some(
              (part) =>
                part.type === "text" && part.text.includes(`"phase":"${phase}"`)
            );
          const lookup = phaseIs("introduction")
            ? "research_leadership"
            : "research_sources";
          const researched = params.prompt
            .slice(latest + 1)
            .some(
              (message) =>
                message.role === "tool" &&
                message.content.some(
                  (part) =>
                    part.type === "tool-result" && part.toolName === lookup
                )
            );
          const toolName =
            researched || phaseIs("briefing-repair") ? "eve__reply" : lookup;
          const tools = params.tools.filter((tool) => tool.name === toolName);
          if (tools.length)
            return { ...params, tools, toolChoice: { type: "tool", toolName } };
        }
        return params.toolChoice && params.toolChoice.type !== "auto"
          ? params
          : { ...params, toolChoice: { type: "required" } };
      },
    };
    return {
      model: wrapLanguageModel({
        model: useHydrogen
          ? openRouterMotiveModel("low", opening ? 768 : undefined)
          : gateway(selection),
        middleware: useHydrogen
          ? [openRouterCostMiddleware, structuredReply]
          : structuredReply,
      }),
      modelContextWindowTokens: useHydrogen ? hydrogenContextWindow : 128_000,
    };
  }),
  reasoning: "low",
});
