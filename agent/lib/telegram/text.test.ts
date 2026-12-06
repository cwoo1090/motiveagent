import { expect, it } from "vitest";
import { telegramText } from "./text";

it("keeps emphasis, bullet lines, and source links with Telegram UTF-16 offsets", () => {
  const [message] = telegramText(
    "📊 **실적**\n\n- [공시](https://example.org/filing) 확인\n\n- **매출** 증가\n- 비용 감소"
  );
  expect(message).toEqual({
    text: "📊 실적\n\n• 공시 확인\n\n• 매출 증가\n\n• 비용 감소",
    entities: [
      { type: "bold", offset: 3, length: 2 },
      {
        type: "text_link",
        offset: 9,
        length: 2,
        url: "https://example.org/filing",
      },
      { type: "bold", offset: 18, length: 2 },
    ],
  });
});

it("recovers bold next to parentheses and percent signs alongside standard bold", () => {
  expect(
    telegramText("📊 **피그마(FIG)**는 **33%**로 성장했고 **실적**도 좋아요")
  ).toEqual([
    {
      text: "📊 피그마(FIG)는 33%로 성장했고 실적도 좋아요",
      entities: [
        { type: "bold", offset: 3, length: 8 },
        { type: "bold", offset: 13, length: 3 },
        { type: "bold", offset: 23, length: 2 },
      ],
    },
  ]);
  expect(telegramText("Ticker**(FIG)** 확인")).toEqual([
    {
      text: "Ticker(FIG) 확인",
      entities: [{ type: "bold", offset: 6, length: 5 }],
    },
  ]);
});

it("formats quotations followed by Korean particles and preserves price ranges", () => {
  const quote = '"AI 서버 수요로 D램 공급 부족이 이어질 것"';
  const prefix = "올리며 ";
  const suffix = "이라고 분석했어요. 삼성전자(+3~4%대)·SK스퀘어(+3~5%대)";
  expect(telegramText(`${prefix}**${quote}**${suffix}`)).toEqual([
    {
      text: prefix + quote + suffix,
      entities: [{ type: "bold", offset: prefix.length, length: quote.length }],
    },
  ]);
});

it("only strikes double-tilde spans between numeric ranges", () => {
  const prefix = "+3~4%대 ";
  expect(telegramText(`${prefix}~~정정~~ +3~5%대`)).toEqual([
    {
      text: `${prefix}정정 +3~5%대`,
      entities: [{ type: "strikethrough", offset: prefix.length, length: 2 }],
    },
  ]);
});

it("preserves escaped or encoded asterisks even next to a recovered span", () => {
  const literal = "**피그마(FIG)**는 *";
  expect(
    telegramText(String.raw`\*\*피그마(FIG)\*\*는 &ast; **피그마(FIG)**는`)
  ).toEqual([
    {
      text: `${literal} 피그마(FIG)는`,
      entities: [{ type: "bold", offset: literal.length + 1, length: 8 }],
    },
  ]);
});

it("leaves code, unpaired stars, and other literal punctuation unchanged", () => {
  const literal = "**피그마(FIG)**는";
  expect(telegramText(`\`${literal}\`\n\n\`\`\`\n${literal}\n\`\`\``)).toEqual([
    {
      text: `${literal}\n\n${literal}`,
      entities: [
        { type: "code", offset: 0, length: literal.length },
        { type: "pre", offset: literal.length + 2, length: literal.length },
      ],
    },
  ]);
  expect(telegramText("**value!**works\n\n**33%로")).toEqual([
    { text: "**value!**works\n\n**33%로" },
  ]);
});

it("spaces literal bullets without changing numbered steps or code", () => {
  expect(telegramText("• 매출\n• 비용")[0]?.text).toBe("• 매출\n\n• 비용");
  expect(telegramText("1. 열기\n2. 확인")[0]?.text).toBe("1. 열기\n2. 확인");
  expect(telegramText("```\n• 매출\n• 비용\n```")[0]?.text).toBe(
    "• 매출\n• 비용"
  );
});

it("splits an oversized formatted span without breaking a surrogate pair", () => {
  const content = `${"가".repeat(4095)}📊나`;
  const chunks = telegramText(`**${content}**`);
  expect(chunks.map((chunk) => chunk.text)).toEqual([
    "가".repeat(4095),
    "📊나",
  ]);
  for (const chunk of chunks) {
    expect(chunk.entities).toEqual([
      { type: "bold", length: chunk.text.length, offset: 0 },
    ]);
  }
});
