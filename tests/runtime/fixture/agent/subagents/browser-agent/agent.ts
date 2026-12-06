import { wrapLanguageModel } from "ai";
import { browserReplyMiddleware } from "@agent/subagents/browser-agent/reply";
import { defineAgent } from "eve";
import { fixtureModel } from "../../lib/model";

export default defineAgent({
  description: "Deterministic lifecycle fixture",
  tool: false,
  defaultTools: false,
  model: wrapLanguageModel({
    model: fixtureModel(true),
    middleware: browserReplyMiddleware,
  }),
});
