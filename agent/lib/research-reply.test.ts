import { expect, it } from "vitest";
import { formatResearchReply } from "./research-reply";
const url = "https://example.com/news";
const sources = new Set([url]);
it("formats the observed Telegram news shape and omits unsolicited citations", () => {
  const body = `요약이에요.\n\n• 시장 흐름: 외국인이 매수했어요. (참고: ${url})\n\n[원문](${url})`;
  expect(formatResearchReply([body], false, sources).join("")).toBe(
    "요약이에요.\n\n**시장 흐름**  \n외국인이 매수했어요."
  );
  expect(formatResearchReply([body], true, sources).join("")).toContain(url);
});
it("preserves a requested link-only response, action links, and code", () => {
  for (const text of [
    `[기사](${url})`,
    "설정을 열어요.\n\n[설정 열기](https://example.com/settings)",
    `\`\`\`md\n(참고: ${url})\n\`\`\``,
  ]) {
    expect(formatResearchReply([text], false, sources).join("")).toBe(text);
  }
});

it("drops an unsolicited separate source bubble while keeping requested ones", () => {
  const parts = ["마감 요약이에요.", `[매체](${url})`];
  expect(formatResearchReply(parts, false, sources)).toEqual([parts[0]]);
  expect(formatResearchReply(parts, true, sources)).toEqual(parts);
});
