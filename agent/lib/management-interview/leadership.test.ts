import { expect, it } from "vitest";
import { directoryIntroduction } from "./leadership";

const directory = {
  evidenceId: "roster",
  kind: "leadership" as const,
  url: "https://www.acme.com/company/leadership/",
  label: "Acme Leadership",
  excerpt: "Min Lee\nChair & CEO",
};
const confirmation = {
  ...directory,
  evidenceId: "release",
  url: "https://news.acme.com/earnings",
  label: "Acme quarterly results",
  excerpt: "Min Lee, Chief Executive Officer of Acme, discussed the results.",
};

it("uses a current directory entry corroborated on a second company page", () => {
  expect(
    directoryIntroduction("Acme", { evidence: [directory, confirmation] })
  ).toEqual({
    participants: [
      { role: "CEO", name: "Min Lee", source: { evidenceId: "roster" } },
    ],
    speakerId: "Min Lee",
  });
});
it("leaves ambiguous names, roles and sources to the research agent", () => {
  for (const excerpt of [
    "Min Lee\nAdvisor to the CEO",
    "Min Lee\nformer CEO",
    "Min Lee\nCEO, Acme Europe",
  ])
    expect(
      directoryIntroduction("Acme", {
        evidence: [{ ...directory, excerpt }, confirmation],
      })
    ).toBeUndefined();
  expect(
    directoryIntroduction("Other", { evidence: [directory, confirmation] })
  ).toBeUndefined();
  expect(
    directoryIntroduction("Acme", { evidence: [directory] })
  ).toBeUndefined();
  expect(
    directoryIntroduction("Acme", {
      evidence: [
        directory,
        { ...confirmation, url: "https://example.net/earnings" },
      ],
    })
  ).toBeUndefined();
});
