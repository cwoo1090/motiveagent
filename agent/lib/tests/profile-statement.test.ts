import { expect, it } from "vitest";
import { verifiedStandingStatement } from "@shared/personal-memory/profile";

it.each([
  ["단기 스윙", "단기 스윙"],
  ["short swing", "short swing"],
  ["만약 내가 적극적인 투자자라면 매번 레버리지를 쓸 거야.", "매번 레버리지를"],
  ["계획 잘 세워봐 손익비도 같이", "손익비도 같이"],
  ["이번 종목만 표로 보여줘.", "표로 보여줘"],
  [
    "If I were an aggressive trader, I would usually hold overnight.",
    "usually hold overnight",
  ],
  ["For example, I prefer high leverage.", "I prefer high leverage"],
  ['She wrote: "I always prefer leverage."', "I always prefer leverage"],
  [
    "나는 종종 “나는 항상 레버리지를 쓴다”라고 말한 사람을 인용한다.",
    "나는 항상 레버리지를 쓴다",
  ],
  ["> I always prefer leverage", "always prefer"],
  ["What if I always prioritize dividends?", "prioritize dividends"],
  ["Code\n```\nI always use leverage.\n```", "always use leverage"],
])(
  "rejects a quoted, hypothetical, scoped or fragmentary source: %s",
  (message, excerpt) => {
    expect(verifiedStandingStatement(message, excerpt)).toBeNull();
  }
);
it.each([
  ["Prefiero bonos.", "Prefiero bonos."],
  ["나는 표로 정리한 답변을 선호한다.", "표로 정리한 답변"],
  [
    "나는 ‘최대 손실’을 먼저 보는 걸 선호한다.",
    "최대 손실’을 먼저 보는 걸 선호",
  ],
  ["Je préfère recevoir des réponses brèves.", "des réponses brèves"],
  ["I never want leverage in my plans.", "leverage in my plans"],
])("preserves authentic scope and negation: %s", (message, excerpt) => {
  expect(verifiedStandingStatement(message, excerpt)).toBe(message);
});
it("binds a change in ordering to the existing profile", () => {
  const change = "이제 손익비보다 최대 손실을 먼저 보여줘";
  expect(verifiedStandingStatement(change, change)).toBeNull();
  expect(verifiedStandingStatement(change, change, true)).toBe(change);
  const oneOff = "이번 종목만 이제 손익비보다 최대 손실을 먼저 보여줘";
  expect(verifiedStandingStatement(oneOff, oneOff, true)).toBeNull();
});
