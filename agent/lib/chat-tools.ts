import { isMotiveChatChannel } from "@shared/chat/channel";
import {
  defineTool,
  type DynamicContext,
  type ToolDefinition,
} from "eve/tools";

/** The interactive chat can discover this tool by name or purpose through Eve's catalog. */
export function onDemandInChat<Input, Output>(
  context: DynamicContext,
  tool: ToolDefinition<Input, Output>
) {
  return isMotiveChatChannel(context.channel.kind)
    ? defineTool<Input, Output>({ ...tool, deferred: true })
    : tool;
}
