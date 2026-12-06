import { expect, it } from "vitest";
import { selectDartPassages } from "./opendart-passages";

it("keeps the values as well as introductory context for an imprecise first read of a compact form", () => {
  const rows = [
    "설비 검사 기록",
    "1. 검사 일자 | 2099-04-05",
    "2. 검사 변경 사유 | 시험 조건 변경",
    "3. 검사 대상 | 하역 설비",
    "4. 검사 변경 공문 | 참고 자료 참조",
    "검증 항목 | 변경 전 | 변경 후\n허용 편차 (°C) | 8 | 3",
    "적용 시점 | 2099-06-01",
  ];
  const result = selectDartPassages(rows, "검사 조건 변경 사유");
  expect(result.truncated).toBe(false);
  expect(result.passages.join("\n")).toBe(rows.join("\n"));
  expect(result.passages.length).toBeLessThanOrEqual(4);
  expect(result.passages.every((p) => p.length <= 1_400)).toBe(true);
});

it("finds a populated comparison under matching column headers in a large mixed document", () => {
  const prose = Array.from(
    { length: 8 },
    (_, index) =>
      `조정 기록 ${String(index + 1)} | 시험 변경에 관한 안내 문서의 조정 기록 ${"가".repeat(210)}`
  );
  const change = "항목 | 조정 전 | 조정 후\n허용 오차 | 10 ms | 3 ms";
  const blank = "항목 | 조정 전 | 조정 후\n별도 시험 | – | ";
  const result = selectDartPassages(
    [...prose, blank, change],
    "시험 변경 조정 내용"
  );
  expect(result.truncated).toBe(true);
  expect(result.passages).toContain(change);
  expect(result.passages.indexOf(change)).toBeLessThan(2);
  expect(result.passages.length).toBeLessThanOrEqual(4);
});

it("keeps specific field reads narrow and distinguishes data rows from narrative mentions", () => {
  const relevant = "실측 요약 | 유효 표본수 (개) | 12";
  const decoys = Array.from(
    { length: 12 },
    (_, i) =>
      `배경 지침 ${String(i + 1)}\n유효 표본수는 각 부서가 별도로 기록한다고 안내했다.`
  );
  const rows = [...decoys, relevant, "비고 | 검사 장소 별도 통지"];
  const result = selectDartPassages(rows, "유효 표본수");
  expect(result.passages[0]).toBe(relevant);
  expect(result.passages.join("\n")).not.toContain("검사 장소");
});

it("does not treat an absent subject in a short table as observed evidence", () => {
  const result = selectDartPassages(
    ["재료 | 흑연", "질량 (g) | 27"],
    "발사체 궤도"
  );
  expect(result.matched).toBe(false);
  expect(result.coversFocus).toBe(false);
});

it("surfaces an observed result from prose even when earlier paragraphs mention the same subject", () => {
  const observation = "실측 결과는 총 37건으로 확정됐습니다.";
  const result = selectDartPassages(
    [
      "실측 결과 발표 일정을 안내합니다.",
      "실측 결과의 검증 절차를 소개합니다.",
      "실측 결과를 검토한 담당 기관을 설명합니다.",
      "실측 결과는 감사위원회에 제출할 예정입니다.",
      observation,
    ],
    "실측 결과"
  );
  expect(result.passages[0]).toBe(observation);
});
