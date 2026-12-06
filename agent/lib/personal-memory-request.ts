import { z } from "zod";
import { findingReplyBasisSchema } from "@shared/personal-memory/schema";
import type { AgentModeContext } from "./mode";

import { requestsNoRetention } from "@shared/personal-memory/retention";

// These are direct edit commands, a conservative fast path for the foreground.
// Other preferences may still be learned after delivery. An ordinary recall
// question or a message that only quotes a command should stay on that path.
const englishPoliteness =
  /^(?:please|(?:can|could|would) you(?: please)?)\s+/iu;
const englishRemember =
  /^remember\s+(?:that\s+(?:i|we)\b|(?:i|we)\s+|this(?:\s+(?:about me|for later|for next time|for future chats))?(?:$|\s*[:,])|my preferences?(?: (?:is|for|to)\b|\s*:))/iu;
const englishEdit =
  /^(?:(?:update|edit|change|correct|replace|set) my (?:saved )?(?:profile|preferences?|notes?|investment criteria)\b|(?:save|store|record|add) (?:this (?:preference|note) |this )?(?:in|to|as) (?:(?:my|your|an?|enduring|personal|investment|long-term) )*(?:memory|profile|notes?|preferences?)\b)/iu;
const koreanRemember =
  /기억해\s*(?:줘요?|주세요|줄래요?|주실래요?|둬요?|두세요|놔요?)$/u;
const koreanEditTarget =
  /(?:메모리|프로필|(?:내|제|기존|저장된|저장한)\s*(?:투자\s*)?(?:선호|기준|원칙|노트|메모)|(?:내|제|기존|저장된|저장한)\s+.{1,60}(?:노트|메모)[를을]|(?:개인\s*)?(?:노트|메모)(?:에|로))/u;
const koreanEdit =
  /(?:(?:저장|기록|추가|수정|정정|변경|갱신|업데이트)해\s*(?:줘요?|주세요|둬요?|두세요)|바꿔\s*(?:줘요?|주세요))$/u;

function userAuthoredText(text: string) {
  return text
    .normalize("NFKC")
    .replace(/```[\s\S]*?(?:```|$)/gu, " ")
    .replace(
      /`[^`\n]*(?:`|$)|^\s*>[^\n]*|“[^”\n]*”|‘[^’\n]*’|"[^"\n]*"|'[^'\n]*'/gmu,
      " "
    );
}

// A user may clarify a quoted finding without using a command like “save my
// preference”. This fast path is used only after resolving that finding's owner.
export function findingScopeCorrection(text: string) {
  if (requestsNoRetention(text)) return false;
  const authored = userAuthoredText(text).trim();
  return authored.split(/[.!。！\n]+/u).some((part) => {
    const sentence = part.trim();
    if (!sentence || /[?？]/u.test(sentence)) return false;
    return (
      /(?:내가|제가)\s*.{0,45}(?:보려던|보려고 한|보고 싶었던|궁금한|궁금했던|확인하려던|알고 싶었던|말한|원했던)\s*(?:건|것은|대상은|범위는)\s*\S/iu.test(
        sentence
      ) ||
      /^(?:(?:아니|아뇨|아니요)[,，]?\s*)?(?:내|제)\s*(?:관심(?:사| 범위)?|조사 범위|질문(?:의)? 범위)[은는]\s*\S/u.test(
        sentence
      ) ||
      /(?:앞으로|이 조사에서는|내가 맡긴 조사에서는).{0,85}(?:만|한정해서)\s*(?:봐|보(?:여|아)|확인해|챙겨|조사해)\s*(?:줘|주세요|주면 돼)/u.test(
        sentence
      ) ||
      /^(?:(?:no|actually|to clarify)[,，:]?\s*)?(?:i (?:only |really )?(?:meant|wanted to (?:know|track|follow|compare))\b|my (?:actual |original )?(?:question|research (?:focus|scope)) (?:is|was)\b|what i (?:meant|wanted to know) (?:was|is)\b)/iu.test(
        sentence
      )
    );
  });
}

// Only the latest visible message can supply the referent for a bare question.
// An unrelated question should still use the ordinary WebChat context.
export function asksAboutVisibleFinding(text: string) {
  const question = userAuthoredText(text).trim();
  return (
    /^(?:(?:그럼|근데|그러면)[ ,]*)?(?:그게|그건|그걸|이게|이건|이걸|(?:그|이|방금(?:\s*그)?)\s*(?:공시|계약|발견|내용|결과|수치|금액|판단))(?:\s|[은는이가를을의과와에로만도?？]|$)/u.test(
      question
    ) ||
    /^(?:(?:so|then|wait)[, ]+)?(?:what (?:does|did|is|was) (?:that|this)\b|what (?:changed|did you mean)\b|(?:which|what) (?:company|issuer|filing|contract) (?:is|was|did) (?:that|this|it)\b|(?:why|how) (?:does|did|is) (?:that|this|it)\b|(?:explain|clarify) (?:that|this)\b)/iu.test(
      question
    )
  );
}

export function foregroundMemoryRequest(text: string) {
  // Quoted material remains in the model's message, but never opts a turn
  // into synchronous storage by itself.
  const normalized = text.normalize("NFKC");
  if (requestsNoRetention(normalized)) return false;
  const authored = userAuthoredText(normalized);
  return authored.split(/[.!?。！？\n]+/u).some((part) => {
    const sentence = part.trim().replace(/\s+/gu, " ");
    const command = sentence.replace(englishPoliteness, "");
    return (
      englishRemember.test(command) ||
      englishEdit.test(command) ||
      koreanRemember.test(sentence) ||
      (koreanEditTarget.test(sentence) && koreanEdit.test(sentence))
    );
  });
}

export function allowsForegroundMemoryWrite({ session }: AgentModeContext) {
  return session.auth.current?.attributes.webChatMemoryWrite === "explicit";
}

export function selectedFindingReply({ session }: AgentModeContext) {
  const attributes = session.auth.current?.attributes;
  const basis = findingReplyBasisSchema.safeParse({
    findingId: attributes?.webChatFindingId,
    noteId: attributes?.webChatFindingNoteId,
    noteRevision: z.coerce
      .number()
      .safeParse(attributes?.webChatFindingNoteRevision).data,
  });
  return basis.success ? basis.data : null;
}
