import { expect, it } from "vitest";
import { dartDocumentBlocks } from "./opendart-passages";

it("carries a table caption and the current column-header group only", () => {
  const { blocks } = dartDocumentBlocks(`
    <h2>운영 보고</h2>
    <table><caption>지역별 처리량 (단위: 건)</caption>
      <thead><tr><th>지역</th><th>1차</th><th>2차</th></tr></thead>
      <tbody><tr><td>동부</td><td>23</td><td>38</td></tr>
      <tr><td role="columnheader">지역</td><td role="columnheader">예상</td><td role="columnheader">확정</td></tr>
      <tr><td>서부</td><td>67</td><td>59</td></tr></tbody>
    </table><table><tr><td>다른 집계</td><td>71</td></tr></table>`);
  expect(blocks).toContain(
    "운영 보고\n지역별 처리량 (단위: 건)\n지역 | 1차 | 2차\n동부 | 23 | 38"
  );
  expect(blocks).toContain(
    "운영 보고\n지역별 처리량 (단위: 건)\n지역 | 예상 | 확정\n서부 | 67 | 59"
  );
  expect(blocks).toContain("운영 보고\n다른 집계 | 71");
});

it("reads nested layout tables with independent units and keeps text around each table in source order", () => {
  const { blocks } = dartDocumentBlocks(`
    <h3>실측</h3>
    <table><tr><td>시험 전
      <table><caption>설비별 (단위: 분)</caption><thead><tr><th>설비</th><th>소요시간</th></tr></thead>
      <tr><td>가</td><td>12</td></tr><tr><td>나</td><td>24</td></tr></table>
      시험 후</td><td><table><caption>검사 (단위: 건)</caption><tr><td>합격</td><td>4</td></tr></table></td></tr></table>`);
  expect(blocks).toEqual([
    "실측",
    "실측\n시험 전",
    "실측\n설비별 (단위: 분)\n설비 | 소요시간\n가 | 12",
    "실측\n설비별 (단위: 분)\n설비 | 소요시간\n나 | 24",
    "실측\n시험 후",
    "실측\n검사 (단위: 건)\n합격 | 4",
  ]);
});

it("recognizes explicit comparative and period columns in unmarked TD rows", () => {
  const { blocks } = dartDocumentBlocks(`
    <table><tr><td>항목</td><td>변경 전</td><td>변경 후</td></tr>
    <tr><td>운영시간</td><td>6시간</td><td>9시간</td></tr></table>
    <table><tr><td>구분</td><td>2024년</td><td>2025년</td></tr>
    <tr><td>총량</td><td>5</td><td>9</td></tr></table>
    <table><tr><td>일정</td><td>2024년</td><td>2025년</td></tr>
    <tr><td>허용 횟수</td><td>2</td><td>3</td></tr></table>`);
  expect(blocks).toContain(
    "항목 | 변경 전 | 변경 후\n운영시간 | 6시간 | 9시간"
  );
  expect(blocks).toContain("구분 | 2024년 | 2025년\n총량 | 5 | 9");
  expect(blocks).toContain("일정 | 2024년 | 2025년");
  expect(blocks).toContain("허용 횟수 | 2 | 3");
});

it("uses the explicitly captioned table's unit when a different unit precedes it", () => {
  const { blocks } = dartDocumentBlocks(`
    <h2>계측</h2><p>(단위: 시간)</p>
    <table><caption>방문자 (단위: 명)</caption><tr><td>오전</td><td>86</td></tr></table>
    <table><caption>묶음 (단위: 회)</caption><tr><td><table><caption>인원 (단위: 명)</caption>
    <tr><td>오후</td><td>41</td></tr></table></td></tr></table>`);
  expect(blocks).toContain("계측\n방문자 (단위: 명)\n오전 | 86");
  expect(blocks).toContain("계측\n인원 (단위: 명)\n오후 | 41");
});

it("preserves the period columns across a full-width row group", () => {
  const { blocks } =
    dartDocumentBlocks(`<table><thead><tr><th>구분</th><th>2025년</th><th>2026년</th></tr></thead>
    <tr><td>생산</td><td>120</td><td>140</td></tr><tr><th colspan="3">영업 부문</th></tr>
    <tr><td>판매</td><td>7</td><td>9</td></tr></table>`);
  expect(blocks).toContain("영업 부문\n구분 | 2025년 | 2026년\n판매 | 7 | 9");
});

it("preserves each outer row and column label next to an embedded breakdown", () => {
  const { blocks } =
    dartDocumentBlocks(`<table><thead><tr><th>지역</th><th>생산량 (백만 톤)</th><th>판매대금 (억원)</th></tr></thead>
    <tr><td>서부</td><td>19</td><td><table><tr><td>현금</td><td>38</td></tr></table></td></tr></table>`);
  expect(blocks).toContain("서부\n생산량 (백만 톤)\n19");
  expect(blocks).toContain("서부\n판매대금 (억원)\n현금 | 38");
  expect(blocks).not.toContain("19");
});
