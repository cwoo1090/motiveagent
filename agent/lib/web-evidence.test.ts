import { expect, it } from "vitest";
import { webEvidence } from "./web-evidence";

it("preserves original evidence and keeps unrelated response bodies out of the model output", () => {
  const quote =
    "NVDA closed at $149.30 on November 25 at 4:00 PM EST, down 3.91%.";
  const irrelevant = "Navigation and unrelated help text.\n\n".repeat(150);
  const content = `${irrelevant}${quote}\n\n${irrelevant}`;
  const evidence = webEvidence(
    {
      url: "https://example.com/quotes/NVDA",
      content,
      contentType: "text/html",
      truncated: true,
    },
    "NVDA closing price and November 25 percentage change"
  );

  expect(evidence).toMatchObject({
    url: "https://example.com/quotes/NVDA",
    sourceTruncated: true,
    matchedFocus: true,
  });
  expect(evidence.excerpts.join("\n")).toContain(quote);
  expect(evidence.excerpts.every((excerpt) => content.includes(excerpt))).toBe(
    true
  );
  expect(evidence.excerpts.join("").length).toBeLessThanOrEqual(2_460);
  expect(evidence).not.toHaveProperty("content");
});

it("retains the session and timestamp alongside a matching market quote", () => {
  const menu =
    "[Stock market](https://example.com/market) NVDA quotes.\n\n".repeat(140);
  const quote = "After hours: $151.22, up 1.29%, at 7:59 PM EST.";
  const evidence = webEvidence(
    {
      url: "https://example.com/quotes/NVDA",
      content: `${menu}NVIDIA NVDA quote\n\n$149.30 at regular session close.\n\n${quote}\n\n${menu}`,
      contentType: "text/html",
      truncated: false,
    },
    "NVIDIA NVDA share price close after-hours timestamp"
  );
  expect(evidence.excerpts.join("\n")).toContain(quote);
});

it("reports a focus miss and returns only a bounded sample", () => {
  const content = "A topic with no relevant evidence.\n\n".repeat(250);
  const evidence = webEvidence(
    {
      url: "https://example.com/a",
      content,
      contentType: "text/plain",
      truncated: false,
    },
    "코스피 기준금리"
  );

  expect(evidence.matchedFocus).toBe(false);
  expect(evidence.excerpts).toHaveLength(1);
  expect(evidence.excerpts[0]?.length).toBeLessThanOrEqual(820);
});

it("maps independent questions about a public access guide to genuine excerpts and leaves missing topics open", () => {
  const arrival = "The trail gate opens at 08:30 on weekdays.";
  const access = "The wheelchair route begins at the south entrance.";
  const content = [
    arrival,
    "The valley was surveyed many years ago. ".repeat(85),
    access,
    "[Navigation](https://park.example/kayak-rental)",
  ].join("\n\n");
  const questions = ["trail gate", "wheelchair route", "kayak rental"];
  const evidence = webEvidence({
    url: "https://park.example/access",
    content,
    contentType: "text/markdown",
    truncated: false,
    questions,
  });
  const passagesFor = (question: string) =>
    evidence.questionMatches
      ?.find((match) => match.question === question)
      ?.passageIndexes.map((i) => evidence.excerpts[i]) ?? [];
  expect(passagesFor("trail gate").join("")).toContain(arrival);
  expect(passagesFor("wheelchair route").join("")).toContain(access);
  expect(passagesFor("kayak rental")).toEqual([]);
  expect(evidence.excerpts.length).toBeLessThanOrEqual(3);
  expect(evidence.excerpts.every((text) => content.includes(text))).toBe(true);
});

it("returns a short joint source once when it supports two questions", () => {
  const content = "The journal accepts plain text submissions by 15 March.";
  const evidence = webEvidence({
    url: "https://journal.example/submissions",
    content,
    contentType: "text/plain",
    truncated: false,
    questions: ["submissions", "plain text"],
  });
  expect(evidence.excerpts).toEqual([content]);
  expect(evidence.questionMatches).toEqual([
    { question: "submissions", passageIndexes: [0] },
    { question: "plain text", passageIndexes: [0] },
  ]);
});
