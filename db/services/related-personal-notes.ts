import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { db, personalNotes } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { exactMarketLabels } from "@shared/market-instruments/catalog";

const requestWords = new Set(
  `again about and are can check compare could did does for from give how into
  last latest look more new now of on our please previous recent research revisit
  review see show tell that the this to update us was what with would you
  관련 그거 그것 다시 더 뭐야 보여줘 볼까 봐줘 봐주세요 비교 비교해줘 분석 분석해줘
  살펴봐 살펴봐줘 알려줘 알려주세요 어때 어떻게 이번 지난 지난번 저번 조사 조사해줘
  좀 최근 최신 한번 확인 확인해줘`.split(/\s+/u)
);

// A generic earnings term can refine a named question, but is too weak to
// associate a note about an unrelated issuer with a new investigation.
const broadTerms = new Set(
  `company companies earnings filing filings financial market quarter quarterly
  report reports results revenue sales shares stock stocks
  공시 기업 매출 보고서 분기 실적 주가 주식 종목 회사`.split(/\s+/u)
);
const commonAcronyms = new Set([
  "ai",
  "api",
  "ceo",
  "cfo",
  "cpi",
  "eps",
  "etf",
  "ev",
  "gdp",
  "gpu",
  "it",
  "kr",
  "us",
]);
const particleSuffix =
  "으로부터|에게서|에서는|에서도|으로는|으로도|이라고는|이라고|이라는|이라면|까지|부터|한테|에게|에서|으로|처럼|보다|만큼|이랑|하고|에선|에도|에는|을|를|은|는|이|가|와|과|의|에|로|도|랑|만";
const particles = new RegExp(`(?:${particleSuffix})$`, "u");

function phrasePattern(label: string) {
  const words = label.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.join("[[:space:][:punct:]]*");
}

function queryTerms(query: string, limit = 12) {
  const text = query.slice(0, 2_000).normalize("NFKC");
  const cashtags = new Set(
    (text.match(/\$[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*/giu) ?? []).map((tag) =>
      tag.slice(1).toUpperCase()
    )
  );
  const words = (text.match(/[\p{L}\p{N}]+(?:[.-][a-z0-9]+)*/giu) ?? []).slice(
    0,
    64
  );
  const stems = words.map((word) => {
    const stem = word.replace(particles, "");
    return stem.length >= 2 ||
      /^[A-Z]$/u.test(stem) ||
      cashtags.has(stem.toUpperCase())
      ? stem
      : word;
  });
  const terms = new Map<
    string,
    { term: string; pattern: string; issuer: boolean; focused: boolean }
  >();
  for (let i = 0; i < words.length && terms.size < limit; i++) {
    const word = stems[i] ?? "";
    const term = word.toLowerCase();
    const tagged = cashtags.has(word.toUpperCase());
    // Lowercase initials, the English article "A" and the pronoun "I"
    // cannot identify an issuer. A cashtag makes the intention explicit.
    const singleTicker = tagged || /^[B-HJ-Z]$/u.test(word);
    if (
      (term.length < 2 && !singleTicker) ||
      term.length > 60 ||
      (!tagged && requestWords.has(term)) ||
      (/^\d+$/u.test(term) && !/^\d{6}$/u.test(term))
    )
      continue;

    // A legal name may span words. Prefer the longest exact catalog match,
    // as "SK hynix" and "SK" can refer to different companies.
    let issuer = false;
    const maxLength = Math.min(4, words.length - i);
    for (let length = maxLength; length > 0; length--) {
      const phrase = words.slice(i, i + length).join(" ");
      if (length === 1 && !tagged && commonAcronyms.has(term)) continue;
      // "에코프로" is itself a company. Try the original before stripping 로.
      const labels =
        (length === 1 && tagged
          ? exactMarketLabels(word.toUpperCase())
          : null) ??
        exactMarketLabels(phrase) ??
        exactMarketLabels(stems.slice(i, i + length).join(" "));
      if (!labels) continue;
      const aliases = labels
        .filter((label) => label.length <= 160)
        .map((label) =>
          /^[A-Z]$/u.test(label)
            ? `([$]|(NYSE|NASDAQ)[[:space:]]*:[[:space:]]*)${label}`
            : phrasePattern(label)
        )
        .join("|");
      if (!aliases) continue;
      // Korean suffixes denote relations (e.g. 고객사향) while a longer
      // company name such as 에코프로비엠 denotes a separate listing.
      const pattern = `(^|[^가-힣a-z0-9])(${aliases})(${particleSuffix}|향|발|측){0,2}([^가-힣a-z0-9]|$)`;
      terms.set(pattern, { term, pattern, issuer: true, focused: true });
      i += length - 1;
      issuer = true;
      break;
    }
    if (!issuer && term.length > 1) {
      const pattern = phrasePattern(term);
      terms.set(term, {
        term,
        pattern: /^[a-z0-9]/u.test(term)
          ? `(^|[^a-z0-9])${pattern}([^a-z0-9]|$)`
          : pattern,
        issuer: false,
        focused: !broadTerms.has(term),
      });
    }
  }
  return [...terms.values()];
}

// Cross-session review can be about a recurring metric or decision even when
// every company is different. Issuer names alone do not establish that link.
export function researchInterestTerms(query: string) {
  return queryTerms(query, 32).filter(
    (entry) => entry.focused && !entry.issuer
  );
}

export async function relatedPersonalNotes(
  scope: AccessScope,
  scopeKey: string,
  query: string,
  limit = 4
) {
  const terms = queryTerms(query);
  if (
    !terms.some((term) => term.focused) ||
    !Number.isFinite(limit) ||
    limit < 1
  )
    return [];
  const patterns = terms.map(
    ({ pattern, focused, issuer }) =>
      sql`(${pattern}::text, ${focused}::boolean, ${issuer}::boolean)`
  );
  const title = sql<string>`${personalNotes.content}->>'title'`;
  const body = sql`${personalNotes.content}->>'body'`;
  const sources = sql`jsonb_path_query_array(${personalNotes.content}, '$.sources[*].text')::text`;
  const ranking = db
    .select({
      score: sql<number>`sum(hit * (case when focused then 3 else 1 end))`.as(
        "score"
      ),
    })
    .from(sql`(values ${sql.join(patterns, sql`, `)}) as t(pattern, focused, issuer)
    cross join lateral (select case
      when (${title}) ~* pattern then 6
      when (${body}) ~* pattern then 3
      when ${sources} ~* pattern then 2
      else 0 end as hit) as m`)
    .having(
      terms.some((term) => term.issuer)
        ? sql`bool_or(issuer and hit > 0)`
        : sql`bool_or(focused and hit > 0)`
    )
    .as("ranking");
  return db
    .select({ id: personalNotes.id, title, revision: personalNotes.revision })
    .from(personalNotes)
    .innerJoinLateral(ranking, sql`true`)
    .where(
      and(
        eq(personalNotes.workspaceId, scope.workspaceId),
        eq(personalNotes.userId, scope.userId),
        eq(personalNotes.scopeKey, scopeKey),
        isNotNull(personalNotes.content),
        sql`${personalNotes.content}->>'kind' is distinct from 'profile'`
      )
    )
    .orderBy(
      desc(ranking.score),
      desc(personalNotes.updatedAt),
      personalNotes.id
    )
    .limit(Math.min(8, Math.floor(limit)));
}
