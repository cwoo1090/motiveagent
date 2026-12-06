import { exactMarketLabels } from "@shared/market-instruments/catalog";
import { type InterviewEvidence, rolePattern } from "./evidence";

const directory = /leadership|executive|management|board-of-directors/iu;
const nameLine =
  /^(?:[\p{Lu}][\p{L}.’'-]*(?:\s+[\p{Lu}][\p{L}.’'-]*){1,4}|[가-힣]{2,5})$/u;
const roleLine =
  /^(?:(?:vice chairman|chair(?:man|woman|person)?|president|co-founder|founder|and|of|the|chief executive officer|co-ceo|ceo|대표이사|회장|부회장|사장|[,&/·\s])+)(?:\s*\[\d{4}\s*[~–-]\s*(?:present|현재)\])?$/iu;
const historical =
  /\b(?:former|previous|resigned|retired|stepped down)\b|사임|퇴임/iu;
const normalize = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\d]/gu, "");
const site = (url: string) =>
  new URL(url).hostname.replace(
    /^(?:(?:www|news|ir|investor|investors)\.)+/iu,
    ""
  );

// Only fast-track a named entry from an issuer directory when another page
// from the same company corroborates it. Otherwise let the agent read the sources.
export function directoryIntroduction(
  company: string,
  output: { evidence: readonly InterviewEvidence[] }
) {
  const evidence = output.evidence.filter((item) => item.kind === "leadership");
  const labels = [...(exactMarketLabels(company) ?? []), company]
    .map(normalize)
    .filter((label) => label.length >= 3);
  const participants = [];
  const seen = new Set<string>();
  for (const item of evidence) {
    const host = site(item.url);
    const brand = host.split(".")[0];
    if (
      !/^[a-z\d-]+\.(?:com|net|org|[a-z]{2}|(?:co|com)\.[a-z]{2})$/iu.test(
        host
      ) ||
      !brand ||
      brand.length < 3 ||
      !labels.some((label) => label.startsWith(brand)) ||
      !directory.test(new URL(item.url).pathname)
    )
      continue;
    const lines = item.excerpt.split("\n").map((line) =>
      line
        .replace(/^[-\sᆞㆍ•]+/u, "")
        .replaceAll("\\", "")
        .trim()
    );
    if (lines.length !== 2) continue;
    const name = lines.find(
      (line) => nameLine.test(line) && !rolePattern.CEO.test(line)
    );
    const title = lines.find(
      (line) => roleLine.test(line) && rolePattern.CEO.test(line)
    );
    if (!name || !title || seen.has(name)) continue;
    const corroborated = evidence.some(
      (other) =>
        other.url !== item.url &&
        site(other.url) === host &&
        labels.some((label) => normalize(other.label).includes(label)) &&
        other.excerpt.includes(name) &&
        rolePattern.CEO.test(other.excerpt) &&
        !historical.test(other.excerpt)
    );
    if (!corroborated) continue;
    seen.add(name);
    participants.push({
      role: "CEO",
      name,
      source: { evidenceId: item.evidenceId },
    });
  }
  return participants[0] && { participants, speakerId: participants[0].name };
}
