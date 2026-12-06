import { isOneOffDreamStatement } from "./dreaming";
import { mayRetainWebChatText } from "./retention";

// A statement must survive removal of quoted/code/example text. The model
// separately identifies the words expressing the speaker's standing position.
const quoted =
  /```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*(?:`|$)|^\s*>[^\n]*|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|«[^»]*»|"[^"\n]*"|(?:^|\s)'[^'\n]+'(?=\s|[,.!?]|$)/gmu;
const hypothetical =
  /\b(?:hypothetically|suppose|supposing|imagine (?:that )?I|if I (?:were|had to)|as an example|for example|role[- ]?play|pretend|translate (?:this|the following))\b|가정(?:해|하|한다|하면|이라)|만약|가령|예를\s*들|예시(?:로|야|입니다|문장)|예문|번역해|인용(?:하면|문)|라고\s*(?:말했|했어|썼)|\b(?:my friend|the author|someone|they|she|he) (?:says|said|wrote|prefers)\b/iu;
const instance =
  /\b(?:this (?:stock|company|time|one|case|trade)|just for (?:today|now)|for now|today only)\b|(?:이번|이)\s*(?:종목|회사|건|거래|분석|매매|경우)(?:은|는|만|에서|에선|에|을|를)|(?:오늘|지금)(?:만|은)\s/iu;
const adHocRequest =
  /(?:같이|함께|좀|잡아\s*봐|확인해\s*봐|해\s*줘|해\s*주세요|보여\s*줘|봐\s*줘)[.!。！\s]*$|^(?:please |can you |could you |show me |give me |check |compare |include )/iu;
const generalScope =
  /(?:평소|항상|매번|앞으로|때마다|할\s*때|어떤\s*종목|선호|원칙|좋아[하해]|모든|기본(?:적|으로)|주로)|\b(?:always|usually|normally|by default|prefer|in general|from now on|every|whenever|as a rule|for all|when (?:I|you))\b/iu;

const correction =
  /(?:이제(?:부터|는)?|앞으로).{0,100}(?:보다|대신)|\b(?:now|instead|no longer|switch).{0,100}\b(?:before|rather than|instead of|prefer|switch)\b/iu;
const finiteKoreanEnding =
  /(?:다|요|죠|해|줘|지|어|아|며|임|함|음|해라|세요|싶어|선호|위주|금지)[.!。！]*$/u;
const bareTopic = (text: string) => {
  const words = [
    ...new Intl.Segmenter(undefined, { granularity: "word" }).segment(text),
  ].filter((word) => word.isWordLike);
  // Very short noun fragments answer a prior question but do not specify
  // whose preference it is or whether it applies in future investigations.
  if (words.length > 2 || generalScope.test(text)) return false;
  if (/^[\p{Script=Hangul}\s.!。！]+$/u.test(text))
    return !finiteKoreanEnding.test(text);
  return /^(?:short|long|medium|high|low|daily|weekly|monthly|annual)[ -][a-z-]+[.!]?$/iu.test(
    text
  );
};

export function verifiedStandingStatement(
  message: string,
  excerpt: string,
  updating = false
) {
  if (!excerpt.trim() || !mayRetainWebChatText(message)) return null;
  const matches = [
    ...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(
      message
    ),
  ].filter(({ segment }) => segment.includes(excerpt));
  const match = matches[0];
  if (!match || matches.length !== 1) return null;
  const statement = match.segment.trim();
  // Preserve offsets so a quoted or fenced sentence cannot be revived by
  // a different occurrence elsewhere in the message. Inline metric names
  // may be quoted if the surrounding words still state a preference.
  const masked = message
    .replace(quoted, (span) => " ".repeat(span.length))
    .slice(match.index, match.index + match.segment.length);
  const index = match.segment.indexOf(excerpt);
  const unquoted = masked.trim();
  if (
    !unquoted ||
    /[?？]/u.test(statement) ||
    statement.length > 320 ||
    !/[\p{L}\p{N}]/u.test(masked.slice(index, index + excerpt.length)) ||
    (unquoted !== statement &&
      /\b(?:say|says|said|quote[ds]?|wrote|dijo|dice|disait|écrit)\b|인용|라고\s*(?:말|했|썼)/iu.test(
        unquoted
      )) ||
    hypothetical.test(statement) ||
    isOneOffDreamStatement(message, statement) ||
    instance.test(statement) ||
    bareTopic(unquoted) ||
    (adHocRequest.test(unquoted) &&
      !generalScope.test(unquoted) &&
      !(updating && correction.test(unquoted)))
  )
    return null;
  return statement;
}
