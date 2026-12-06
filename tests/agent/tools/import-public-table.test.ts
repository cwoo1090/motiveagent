import type * as EveTools from "eve/tools";
import { describe, expect, it, vi } from "vitest";
import { parsePublicTable } from "@agent/lib/public-table/table";
import { downloadPublicTable } from "@agent/lib/public-table/download";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import dynamicTable from "@agent/tools/import_public_table";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock(import("@agent/lib/public-table/download"), () => ({
  downloadPublicTable: vi.fn<typeof downloadPublicTable>(),
}));

const source = { url: "https://example.org/report", contentType: "text/html" };
const csv = {
  url: "https://example.org/export",
  contentType: "text/csv; charset=utf-8",
};
const html = `<table><caption>Summary</caption><tr><td>USD</td></tr></table>
<table><caption>자동차 판매</caption><thead><tr><th rowspan="2">Period</th><th colspan="2">Units</th></tr>
<tr><th>Domestic</th><th>Export</th></tr></thead><tbody>
<tr><th rowspan="2">2025</th><td>12<span>3</span></td><td></td></tr>
<tr><td>4&amp;5</td><td>6<br>revised</td></tr></tbody></table>`;
const caller = {
  authenticator: "chat-task-worker",
  principalId: "test",
  principalType: "user" as const,
  attributes: {
    workspaceId: "workspace",
    chatTaskId: "task",
    chatTaskRevision: "1",
  },
};
const context = dynamicContextFor({
  channel: { kind: "channel:chat-task", metadata: {} },
  auth: { current: caller, initiator: caller },
});

describe("full public research tables", () => {
  it("keeps quoted CSV, duplicate headings, empty cells, leading zeros and precision", () => {
    expect(
      parsePublicTable({
        ...csv,
        body: '\uFEFFname,qty,qty,notes\r\n"Metro, Inc.",00042,1.2300,"one\r\ntwo"\r\n"Say ""yes""",,0,\r\n',
      })
    ).toMatchObject({
      status: "available",
      tableIndex: 1,
      rows: [
        ["name", "qty", "qty", "notes"],
        ["Metro, Inc.", "00042", "1.2300", "one\r\ntwo"],
        ['Say "yes"', "", "0", ""],
      ],
    });
  });
  it("lists separate tables, then uses the selected grid with merged-cell anchors", () => {
    expect(parsePublicTable({ ...source, body: html })).toMatchObject({
      status: "choose_table",
      tableCount: 2,
      tables: [
        { tableIndex: 1, caption: "Summary" },
        { tableIndex: 2, caption: "자동차 판매" },
      ],
    });
    expect(parsePublicTable({ ...source, body: html }, 2)).toMatchObject({
      status: "available",
      title: "자동차 판매",
      source: { url: source.url },
      rows: [
        ["Period", "Units", ""],
        ["", "Domestic", "Export"],
        ["2025", "123", ""],
        ["", "4&5", "6 revised"],
      ],
    });
  });
  it("rejects unsupported, ambiguous or oversized data without returning partial rows", () => {
    expect(() =>
      parsePublicTable({ ...csv, body: 'a,b\n"unterminated' })
    ).toThrow(/quote/iu);
    expect(() => parsePublicTable({ ...csv, body: "a,b\n1,2" }, 2)).toThrow(
      "one table"
    );
    expect(() => parsePublicTable({ ...source, body: html }, 3)).toThrow(
      "index"
    );
    expect(() =>
      parsePublicTable({ ...source, body: "<p>No table</p>" })
    ).toThrow("No HTML tables");
    expect(() => parsePublicTable({ ...csv, body: "a,".repeat(520) })).toThrow(
      "exceeds the import limit"
    );
    expect(() =>
      parsePublicTable({
        ...source,
        contentType: "application/json",
        body: '{"x":1}',
      })
    ).toThrow("Expected");
  });
  it("issues a complete file receipt to the research worker and limits the model preview", async () => {
    vi.mocked(downloadPublicTable).mockResolvedValueOnce({
      ...csv,
      body: "x,y\n1,2\n3,4\n5,6\n7,8",
    });
    const tool = dynamicTool(
      await evaluateDynamic(dynamicTable, context),
      "import_public_table"
    );
    const result = await tool.execute({ url: csv.url }, toolContextFor());
    expect(result).toMatchObject({
      status: "available",
      dataset: { rowCount: 5, complete: true },
      rows: [
        ["x", "y"],
        ["1", "2"],
        ["3", "4"],
        ["5", "6"],
        ["7", "8"],
      ],
    });
    const model = await tool.toModelOutput?.(result);
    expect(model).toMatchObject({
      type: "json",
      value: {
        sampleLimited: true,
        sample: [
          ["x", "y"],
          ["1", "2"],
          ["3", "4"],
          ["5", "6"],
        ],
      },
    });
    expect(JSON.stringify(model)).not.toContain('"rows":');
  });
  it("requires an authenticated web user for inline public table imports", async () => {
    const root = dynamicContextFor({
      channel: { kind: "channel:eve", metadata: {} },
      auth: { current: caller, initiator: caller },
    });
    expect(await evaluateDynamic(dynamicTable, root)).toBeNull();
    const sessionUser = { ...caller, authenticator: "authjs" };
    const authorized = dynamicContextFor({
      channel: root.channel,
      auth: { current: sessionUser, initiator: sessionUser },
    });
    expect(await evaluateDynamic(dynamicTable, authorized)).toHaveProperty(
      "import_public_table"
    );
  });
});
