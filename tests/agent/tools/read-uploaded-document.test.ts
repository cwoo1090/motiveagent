import { createHash } from "node:crypto";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import type * as EveTools from "eve/tools";
import { expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import documentTool from "@agent/tools/read_uploaded_document";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { officeDocumentText } from "@agent/lib/uploaded-office-text";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
const principal = {
  principalId: "telegram:123",
  principalType: "user" as const,
  authenticator: "telegram-pilot",
  attributes: {
    conversationChannel: "telegram",
    telegramInviteUserId: "123",
    workspaceId: accessScopeForUser("telegram:123").workspaceId,
  },
};
const auth = { current: principal, initiator: principal };
const channel = { kind: "channel:telegram" as const, metadata: {} };
async function archive(members: Record<string, string>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
  });
  for (const [name, xml] of Object.entries(members)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- ZIP entries are written in order.
    await writer.add(name, new TextReader(xml));
  }
  return writer.close();
}

it("reads only content-addressed attachment bytes in this Telegram session's sandbox, including follow-up turns", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(documentTool, dynamicContextFor({ auth, channel })),
    "read_uploaded_document"
  );
  const data = Buffer.from("종목,수익률\n가,10%");
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 16);
  const relative = ".eve/attachments/" + hash + "/_.csv";
  const path = "/workspace/" + relative;
  const ctx = toolContextFor({ auth, channel });
  const readBinaryFile = vi
    .fn<() => Promise<Buffer | null>>()
    .mockResolvedValue(data);
  // SAFETY: this tool consumes only readBinaryFile on the sandbox session.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const getSandbox = async () => ({ readBinaryFile }) as never;
  const result = await tool.execute(
    { path, offset: 0 },
    { ...ctx, getSandbox }
  );
  expect(result).toMatchObject({
    status: "ok",
    text: data.toString(),
    nextOffset: null,
  });
  expect(readBinaryFile).toHaveBeenCalledWith({
    path: relative,
    signal: ctx.abortSignal,
  });
  readBinaryFile
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(Buffer.from("other contents"));
  expect(
    await tool.execute({ path, offset: 0 }, { ...ctx, getSandbox })
  ).toMatchObject({ status: "unavailable" });
  expect(
    await tool.execute({ path, offset: 0 }, { ...ctx, getSandbox })
  ).toMatchObject({ status: "unavailable" });
  await expect(
    tool.execute({ path: "/etc/passwd", offset: 0 }, { ...ctx, getSandbox })
  ).rejects.toThrow("Invalid attachment path");
  await expect(
    tool.execute(
      { path, offset: 0 },
      {
        ...ctx,
        getSandbox,
        session: { ...ctx.session, auth: { current: null, initiator: null } },
      }
    )
  ).rejects.toThrow("An authenticated private chat is required.");
});

it("extracts saved OOXML data without executing formulas or reading embedded files", async () => {
  const signal = new AbortController().signal;
  const xlsx = await archive({
    "xl/sharedStrings.xml": "<sst><si><t>삼성전자</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>ANY_FUNCTION()</f><v>123</v></c></row></sheetData></worksheet>',
    "xl/externalLinks/externalLink1.xml": "<ignored>private</ignored>",
  });
  const sheet = await officeDocumentText(xlsx, "xlsx", signal);
  expect(sheet).toContain("A1\t삼성전자");
  expect(sheet).toContain("B1\t123");
  expect(sheet).not.toMatch(/private|ANY_FUNCTION/u);
  await Promise.all(
    (
      [
        [
          "docx",
          "word/document.xml",
          "<w:document><w:p><w:r><w:t>기업 보고서</w:t></w:r></w:p></w:document>",
        ],
        [
          "pptx",
          "ppt/slides/slide1.xml",
          "<p:sld><a:p><a:r><a:t>기업 보고서</a:t></a:r></a:p></p:sld>",
        ],
      ] as const
    ).map(async ([ext, member, xml]) => {
      expect(
        await officeDocumentText(await archive({ [member]: xml }), ext, signal)
      ).toContain("기업 보고서");
    })
  );
});
