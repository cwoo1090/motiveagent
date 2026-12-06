import { createHash } from "node:crypto";
import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { isMotiveChatChannel } from "@shared/chat/channel";
import { marketChartPrincipal } from "./market-quotes/webchat-principal";
import { parseDelimitedRows } from "./public-table/table";

const pathPattern =
  /^(?:\/workspace\/)?(\.eve\/attachments\/([a-f0-9]{16})\/([\w.-]+))$/u;
export const stagedAttachment = z.string().regex(pathPattern).max(320);

export function attachmentPrincipal(
  context: Parameters<typeof marketChartPrincipal>[0]
) {
  return isMotiveChatChannel(context.channel.kind)
    ? marketChartPrincipal(context)
    : null;
}

export async function readChatAttachment(path: string, ctx: ToolContext) {
  if (!attachmentPrincipal(ctx))
    throw new Error("An authenticated private chat is required.");
  const [, relative, hash, name] = pathPattern.exec(path) ?? [];
  if (!relative || !name || name === "." || name === "..")
    throw new Error("Invalid attachment path.");
  const sandbox = await ctx.getSandbox();
  const data = await sandbox.readBinaryFile({
    path: relative,
    signal: ctx.abortSignal,
  });
  if (
    !data ||
    data.length > 20 * 1024 * 1024 ||
    createHash("sha256").update(data).digest("hex").slice(0, 16) !== hash
  )
    return null;
  return { name, data };
}

export function decodeUploadedText(data: Uint8Array) {
  if (data[0] === 0xff && data[1] === 0xfe)
    return new TextDecoder("utf-16le", { fatal: true }).decode(data);
  if (data[0] === 0xfe && data[1] === 0xff)
    return new TextDecoder("utf-16be", { fatal: true }).decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("euc-kr", { fatal: true }).decode(data);
  }
}

export async function privateTableFile(path: string, ctx: ToolContext) {
  const file = await readChatAttachment(path, ctx);
  if (
    !file ||
    file.data.length > 4 * 1024 * 1024 ||
    !/\.(?:csv|tsv)$/iu.test(file.name)
  ) {
    throw new Error(
      "Use a CSV or TSV attached to this conversation, up to 4 MiB."
    );
  }
  const text = decodeUploadedText(file.data);
  if (text.includes("\u0000"))
    throw new Error("The table is not readable text.");
  const rows = parseDelimitedRows(
    text,
    /\.tsv$/iu.test(file.name) ? "\t" : ","
  );
  if (!rows.length) throw new Error("The table is empty.");
  return { path: "telegram_upload.json", content: JSON.stringify(rows) };
}
