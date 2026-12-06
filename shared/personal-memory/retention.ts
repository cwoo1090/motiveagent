const noRetention =
  /(?:^\s*|\b(?:please|(?:could|can|would)\s+you)\s+)forget\b|\b(?:(?:do\s+not|don['’]t|never)\s+(?:remember|save|store|retain|record|memorize|log|keep)\b|(?:delete|remove|erase)\b.{0,56}\b(?:memory|memories|note|notes|profile)\b|off\s+the\s+record\b)|(?:잊어\s*(?:버려\s*)?(?:줘|주)|(?:기억|메모리|메모|기록|저장|남기)\s*(?:에(?:서)?|로|을|를)?\s*(?:해\s*두|하|시키|해)?\s*(?:지\s*마|지\s*말|삭제|지워|남기지|빼\s*줘)|(?:저장|기억|기록)하면\s*안\s*(?:돼|되))/iu;
export function requestsNoRetention(text: string) {
  return noRetention.test(text);
}

export const credentialText =
  /(?:\bBearer\s+[\w.~+/=-]+|sk-(?:proj-)?[\w-]{12,}|gh[pousr]_[\w]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)|(?:password|passcode|api[_ -]?key|client[_ -]?secret|access[_ -]?token|refresh[_ -]?token|비밀번호|인증코드)\s*[:=]\s*\S/iu;

export function publicPageUrl(raw: string) {
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" || url.username || url.password) return null;
  if (
    [...url.searchParams.keys()].some((key) =>
      /token|secret|password|signature|credential|api.?key|authorization|^key$|^sig$/iu.test(
        key
      )
    ) ||
    credentialText.test(url.pathname)
  )
    return null;
  url.hash = "";
  return url.href;
}

export const privateDetails =
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{6}[- ]?[1-4]\d{6}\b|\b\d{3}-\d{3,4}-\d{4}\b|(?:계좌\s*번호|주민\s*(?:등록)?\s*번호|카드\s*번호|account\s+number|card\s+number|my\s+(?:password|passcode)\s+is)\s*[:=]?\s*\S/iu;

// The filing gate reuses only public research and eligible user-facing text.
export function mayRetainWebChatText(text: string) {
  if (
    !text.trim() ||
    credentialText.test(text) ||
    privateDetails.test(text) ||
    requestsNoRetention(text)
  )
    return false;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"\x60\])]+/giu)) {
    if (!publicPageUrl(match[0])) return false;
  }
  return true;
}
