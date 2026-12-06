import type { completePersonalMemoryCapture } from "@db/services/personal-memory-captures";
import { env } from "@shared/environment";
import type { MemorySkipReason } from "@shared/personal-memory/skip-reason";

const labels: Record<MemorySkipReason, string> = {
  "model.price_lookup": "건너뜀 · 단순 시세 조회로 판단",
  "model.unclear_context": "건너뜀 · 요청의 대상이나 목적이 불분명하다고 판단",
  "model.routine_request": "건너뜀 · 이번 대화에서만 필요한 요청으로 판단",
  "model.acknowledgment": "건너뜀 · 인사나 짧은 호응으로 판단",
  "model.already_covered": "건너뜀 · 기존 노트에 이미 반영됐다고 판단",
  "model.insufficient_evidence": "건너뜀 · 새로 기록할 근거가 부족하다고 판단",
  "code.duplicate": "저장 제외 · 같은 내용이 기존 노트에 있음",
  "code.insufficient_evidence": "저장 제외 · 사용할 수 있는 근거가 부족함",
  "code.ineligible_profile":
    "저장 제외 · 프로필에 필요한 직접 발언 조건을 충족하지 않음",
  "code.unavailable_target": "저장 제외 · 대상 노트를 갱신할 수 없음",
  "code.retention_request": "저장 제외 · 저장 거부 또는 삭제 요청",
  "code.no_change": "저장 제외 · 적용할 변경 없음",
};

export function reportMemorySkip(
  receipt: Awaited<ReturnType<typeof completePersonalMemoryCapture>>
) {
  if (!receipt || env.NODE_ENV === "production") return;
  const { sessionId, turnId, captureId, reason } = receipt;
  console.info(
    `[personal-memory] ${JSON.stringify({ sessionId, turnId, captureId, reason, message: labels[reason] })}`
  );
}
