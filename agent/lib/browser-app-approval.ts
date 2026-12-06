// Shared between the browser workflow and the Telegram inbound handler.
export const appApprovalDone = {
  id: "browser-app-approval-done",
  label: "인증 완료",
};
export const appApprovalMissing = "앱에서 인증 요청을 받지 못했어요.";
export const appApprovalTrouble = "앱에서 인증을 완료하지 못했어요.";

// Only short status reports have a special meaning while an app approval is
// pending. Never forward a credential or interpret an unrelated message as consent.
export function appApprovalResponse(text: string) {
  if (text.length > 120) return undefined;
  const value = text
    .trim()
    .replaceAll(/\s+/gu, "")
    .replace(/[.!~。]+$/u, "");
  if (
    /^(?:응|네|넵|예)?[,，]?(?:제가|내가)?(?:방금|지금|이미)?(?:[가-힣A-Za-z]{0,12}앱에서)?(?:인증|승인|다)(?:을|를)?(?:완료|완료했|완료됐|했|됐|마쳤|끝냈|끝났)(?:어|어요|습니다|음|다|요)?$/u.test(
      value
    ) ||
    /^(?:했어|했어요|완료|끝났어|끝났어요)$/u.test(value)
  )
    return { optionId: appApprovalDone.id };
  const aboutApproval = /인증|승인|알림|푸시|요청/u.test(value);
  if (
    (aboutApproval || /^(?:아직)?(?:안|못)/u.test(value)) &&
    /안(?:왔|와|오|떠|뜨|보)|못받|오지않|도착하지않|(?:알림|요청)(?:이|가)?없/u.test(
      value
    )
  )
    return { text: appApprovalMissing };
  if (
    aboutApproval &&
    /안(?:돼|되|됐|했)|못(?:해|했)|되지않|실패|오류|에러/u.test(value)
  )
    return { text: appApprovalTrouble };
  return undefined;
}

// The worker describes the action inside the app. Chat owns all instructions
// about where to return or how to report the result.
export function appApprovalInstruction(instruction: string) {
  const original = instruction.trim();
  let removed = false;
  const lines: string[] = [];
  for (const line of original.split(/\r?\n/u)) {
    const sentences = line.split(/(?<=[.!?。！？])\s+/u);
    const steps = sentences.filter(isAppInstruction);
    if (steps.length === sentences.length) {
      lines.push(line);
      continue;
    }
    removed = true;
    if (steps.length) lines.push(steps.join(" "));
  }
  if (!removed) return original;
  const caption = lines
    .join("\n")
    .replace(/\n(?:[ \t]*\n){2,}/gu, "\n\n")
    .trim();
  return /(?:승인|확인|인증)[^.!?。！？\n]{0,50}(?:주세요|하세요|바랍니다|누르|눌러)/u.test(
    caption
  )
    ? caption
    : "휴대폰의 인증 앱에서 대기 중인 요청을 확인하고 승인해 주세요.";
}

function isAppInstruction(sentence: string) {
  if (
    /(?:입력|조작|인증)\s*완료[’”\x27"」』]?\s*(?:버튼|[을를]?\s*(?:누르|눌러|선택)|라고\s*(?:알려|입력|답장))/u.test(
      sentence
    )
  )
    return false;
  const directions = sentence
    .replace(/[“‘「『][^”’」』]*[”’」』]/gu, "")
    .replace(/(["'])[^"']*\1/gu, "");
  return !/브라우저|라이브\s*뷰|텔레그램|채팅|대화방|웹\s*(?:페이지|화면|사이트)|(?:원래|이전|기존)\s*화면|(?:돌아(?:와|오|가)|복귀)[^.!?]{0,16}(?:완료|알려|답장)|조작\s*완료|입력\s*완료|(?:알려|답장|회신)\s*주/u.test(
    directions
  );
}
