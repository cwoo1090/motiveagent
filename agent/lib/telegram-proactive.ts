import { accessScopeForUser } from "@shared/identity/access-scope";
import { runtimePersonalNoteNamespace } from "./personal-note-namespace";
import {
  initializeTelegramFollowUps,
  setWebChatPilot,
} from "@db/services/webchat-pilot";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";

export async function telegramAlertCommand(command: string, userId: string) {
  const name = /^\/(alerts|alerts_on|alerts_off)(?:@motivetesttestbot)?$/iu
    .exec(command)?.[1]
    ?.toLowerCase();
  if (!name || !(await isInvitedTelegramUser(userId))) return null;
  const scope = accessScopeForUser(`telegram:${userId}`);
  const ns = runtimePersonalNoteNamespace();
  const state =
    name === "alerts"
      ? await initializeTelegramFollowUps(ns, scope)
      : await setWebChatPilot(ns, scope, name === "alerts_on");
  if (!state.available) return "이 계정의 자동 후속 알림을 사용할 수 없어요.";
  return state.enabled
    ? "자동 후속 알림이 켜져 있어요. 공시나 확정 종가에서 이전 질문에 전할 변화가 생기면 원래 대화에 보내요. /alerts_off 로 끌 수 있어요."
    : "자동 후속 알림이 꺼져 있어요. 공시·확정 종가 후속 분석을 받으려면 /alerts_on 을 보내세요.";
}
