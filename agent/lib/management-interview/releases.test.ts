import { describe, expect, it } from "vitest";
import { classifyInterviewRelease, preferInterviewReleases } from "./releases";

function doc(key: string, title: string, date: string) {
  const url = `https://example.com/news/${key}`;
  return {
    key,
    release: classifyInterviewRelease({
      url,
      title,
      content: `# ${title}\n\n${date}\n\nOfficial disclosure.`,
    }),
  };
}

describe("interview release selection", () => {
  it("prefers the confirmed reporting period regardless of retrieval order", () => {
    const early = doc(
      "preliminary",
      "예시전자 2026년 3분기 잠정실적 발표",
      "2026/10/08"
    );
    const final = doc("final", "예시전자 2026년 3분기 실적 발표", "2026/10/29");
    const next = doc("future", "예시전자 2026년 4분기 잠정 실적", "2027/01/10");
    expect(early.release).toMatchObject({
      fiscalYear: 2026,
      quarter: 3,
      status: "preliminary",
    });
    expect(
      preferInterviewReleases([early, final, next], "2026-12-05").map(
        ({ key }) => key
      )
    ).toEqual(["final"]);
    expect(
      preferInterviewReleases([next, final, early], "2026-12-05").map(
        ({ key }) => key
      )
    ).toEqual(["final"]);
    expect(
      preferInterviewReleases([final, early], "2026-10-12").map(
        ({ key }) => key
      )
    ).toEqual(["preliminary"]);
    expect(
      preferInterviewReleases([final, next], "2027-01-11").map(({ key }) => key)
    ).toEqual(["future"]);
  });

  it("applies amendments only within the matching fiscal period and cutoff", () => {
    const draft = doc(
      "guidance",
      "Example Announces Preliminary Q3 FY27 Earnings",
      "November 27, 2026"
    );
    const final = doc(
      "release",
      "Example Announces Third Quarter Fiscal 2027 Results",
      "December 2, 2026"
    );
    const amended = doc(
      "amended",
      "Example Amended Earnings Results for FY2027 Q3",
      "December 5, 2026"
    );
    const older = doc(
      "prior",
      "Example Restated Earnings Results for Q2 FY2027",
      "December 7, 2026"
    );
    const updatedDraft = doc(
      "updated-guidance",
      "Example Revised Preliminary Q3 FY27 Earnings",
      "December 4, 2026"
    );
    expect(draft.release?.status).toBe("preliminary");
    expect(updatedDraft.release?.status).toBe("preliminary");
    expect(
      preferInterviewReleases([final, updatedDraft, draft], "2026-12-04").map(
        ({ key }) => key
      )
    ).toEqual(["release"]);
    expect(amended.release).toMatchObject({
      fiscalYear: 2027,
      quarter: 3,
      status: "revised",
      publishedAt: "2026-12-05",
    });
    expect(
      preferInterviewReleases([older, amended, draft, final], "2026-12-03").map(
        ({ key }) => key
      )
    ).toEqual(["release"]);
    expect(
      preferInterviewReleases([older, amended, draft, final], "2026-12-08").map(
        ({ key }) => key
      )
    ).toEqual(["amended"]);
  });
});
