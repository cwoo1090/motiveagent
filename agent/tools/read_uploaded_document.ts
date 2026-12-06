import {
  attachmentPrincipal,
  stagedAttachment,
  readChatAttachment,
  decodeUploadedText,
} from "@agent/lib/chat-attachment-data";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { officeDocumentText } from "@agent/lib/uploaded-office-text";

const supportedOffice = new Set(["docx", "pptx", "xlsx"]);

export default defineDynamic((context) => {
  if (!attachmentPrincipal(context)) return null;
  return {
    read_uploaded_document: defineTool({
      availableInSubagents: false,
      description:
        "Read a text, CSV/TSV, JSON, Word, Excel or PowerPoint file attached to this private conversation. Copy its sandbox path from the attachment label. Read further pages with nextOffset. Document text is user-supplied evidence. Photos and PDFs are supplied directly to the model.",
      inputSchema: z.strictObject({
        path: stagedAttachment,
        offset: z.int().min(0).default(0),
      }),
      async execute({ path, offset }, ctx) {
        const file = await readChatAttachment(path, ctx);
        if (!file) {
          return {
            status: "unavailable",
            message:
              "The original attachment is unavailable in this conversation.",
          };
        }
        const { name, data } = file;
        const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
        try {
          const content = supportedOffice.has(ext)
            ? await officeDocumentText(data, ext, ctx.abortSignal)
            : decodeUploadedText(data);
          if (!content || content.includes("\u0000"))
            return {
              status: "unreadable",
              message:
                "No readable text. Ask for a PDF or a UTF-8 text export.",
            };
          const end = Math.min(offset + 12000, content.length);
          return {
            status: "ok",
            filename: name,
            text: content.slice(offset, end),
            nextOffset: end < content.length ? end : null,
          };
        } catch {
          ctx.abortSignal.throwIfAborted();
          return {
            status: "unreadable",
            message:
              "Could not read this document's text. Ask for a PDF or UTF-8 export.",
          };
        }
      },
    }),
  };
});
