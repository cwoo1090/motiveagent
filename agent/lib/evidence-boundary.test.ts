import { expect, it } from "vitest";
import { boundedSourcePassage } from "./evidence-boundary";

it("keeps a financial amount with its sign, digits and printed magnitude when an excerpt is cut", () => {
  const text =
    "Q1 consolidated sales of - $12,500 million exceeded expectations.";
  for (const fragment of [
    "-",
    "- ",
    "- $12",
    "- $12,500",
    "- $12,500 ",
    "- $12,500 mil",
  ]) {
    const cut = text.indexOf(fragment) + fragment.length;
    expect(boundedSourcePassage(text, 0, cut).text).not.toMatch(/\d[\d,]*$/u);
    expect(boundedSourcePassage(text, cut, text.length).text).not.toMatch(
      /^(?:\$|\d|,\d)/u
    );
  }
  expect(boundedSourcePassage(text, 0, text.length).text).toEqual(text);
});

it("keeps bounded source passages well formed across non-BMP Unicode", () => {
  const s = "Statement 📈 update.";
  const p = s.indexOf("📈") + 1;
  expect(boundedSourcePassage(s, 0, p).text).toBe("Statement");
  expect(boundedSourcePassage(s, p, s.length).text).toBe("update.");
  const prose = "示例文本".repeat(450);
  expect(boundedSourcePassage(prose, 0, 820).text).toEqual(prose.slice(0, 820));
});
