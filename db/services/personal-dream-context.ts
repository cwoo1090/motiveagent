import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  notInArray,
  sql,
} from "drizzle-orm";
import { personalNotes } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type { DreamNote } from "@shared/personal-memory/dreaming";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";
import { researchInterestTerms } from "./related-personal-notes";

const maxNotes = 12;
const conversationalWords =
  /^(?:actually|also|always|care|consider|could|doing|every|first|focus|help|important|instead|investor|just|know|like|looking|matter|me|more|much|my|need|never|only|other|our|out|over|prefer|rather|really|their|them|then|there|these|they|think|those|usually|want|when|whether|which|while|will|your|궁금.*|관심.*|경우|다른|대해서|때문.*|먼저|보고|보고싶.*|보다는|사람|실제|실제로|알고|이건|이번만|이번에만|있었.*|있는지|중요.*|지금|하고|확인하고|확인할.*)$/iu;

// These investment terms commonly appear in either language across filings
// and conversations. Other terms keep the normal lexical retrieval behavior.
const equivalents = [
  {
    term: /^(?:발주|수주|주문|(?:orders?|bookings?)$)/iu,
    pattern: "(발주|수주|주문|\\yorders?\\y|\\ybookings?\\y)",
  },
  {
    term: /^(?:설비투자|capex|자본지출)$/iu,
    pattern:
      "(설비[[:space:]]*투자|자본[[:space:]]*지출|\\ycapex\\y|\\ycapital[[:space:]]+expenditures?\\y)",
  },
  {
    term: /^(?:재고|(?:inventory|inventories)$)/iu,
    pattern: "(재고|\\yinventor(y|ies)\\y)",
  },
  {
    term: /^(?:마진|이익률|margins?$)/iu,
    pattern: "(마진|이익률|\\ymargins?\\y)",
  },
];

function topicPatterns(notes: DreamNote[]) {
  const all = new Set<string>();
  for (const note of notes) {
    const perNote = new Set<string>();
    for (const source of note.sources) {
      if (source.kind !== "user_message") continue;
      for (const { term, pattern } of researchInterestTerms(source.text)) {
        if (conversationalWords.test(term)) continue;
        const equivalent = equivalents.find((group) => group.term.test(term));
        perNote.add(equivalent?.pattern ?? pattern);
        if (perNote.size >= 8) break;
      }
      if (perNote.size >= 8) break;
    }
    for (const term of perNote) all.add(term);
  }
  return [...all].slice(0, 32);
}

const limitingWords =
  "(한정|경우에만|이번만|이번에만|국한|제외|정정|예외|아니라|않아|\\y(only|except|unless|correction|correcting)\\y)";

export async function loadPersonalDreamContext(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  changedIds: readonly string[],
  linkedIds: readonly string[]
): Promise<DreamNote[]> {
  const seedIds = [...new Set([...changedIds, ...linkedIds])].slice(
    0,
    maxNotes
  );
  if (!seedIds.length) return [];
  const n = personalNotes;
  const owned = and(
    eq(n.workspaceId, scope.workspaceId),
    eq(n.userId, scope.userId),
    eq(n.scopeKey, scopeKey),
    isNotNull(n.content),
    sql`jsonb_path_exists(${n.content}, '$.sources[*] ? (@.kind == "user_message")')`
  );
  const records = await tx
    .select({
      id: n.id,
      revision: n.revision,
      content: n.content,
      questionOrigin: n.questionOrigin,
    })
    .from(n)
    .where(and(owned, inArray(n.id, seedIds)));
  const byId = new Map(records.map((record) => [record.id, record]));
  const seeds = seedIds.flatMap((id) => {
    const record = byId.get(id);
    return record?.content
      ? [
          {
            id,
            revision: record.revision,
            ...record.content,
            questionOrigin: record.questionOrigin,
          },
        ]
      : [];
  });
  const room = maxNotes - seeds.length;
  if (room === 0 || !seeds.length) return seeds;
  const changed = seeds.filter((note) => changedIds.includes(note.id));
  const terms = topicPatterns(changed.length ? changed : seeds);
  if (!terms.length) return seeds;

  const userSources = seeds.flatMap((note) =>
    note.sources.filter((source) => source.kind === "user_message")
  );
  const sessions = [...new Set(userSources.map((source) => source.sessionId))];
  const distinctSource = sql`(item->>'sessionId', item->>'sourceId') not in (values
    ${sql.join(
      userSources.map(
        (source) => sql`(${source.sessionId}::text,${source.sourceId}::text)`
      ),
      sql`, `
    )})`;
  const distinctSession = sql`item->>'sessionId' not in (${sql.join(
    sessions.map((id) => sql`${id}`),
    sql`, `
  )})`;
  const candidateEvidence = scope.userId.startsWith("telegram:")
    ? sql`(${distinctSession} or (${distinctSource} and
        (${n.content}->>'kind' is distinct from 'profile' or item->>'text' ~* ${limitingWords})))`
    : sql`(${distinctSession} or (${distinctSource} and item->>'text' ~* ${limitingWords}))`;
  const directWords = sql`jsonb_path_query_array(${n.content}, '$.sources[*] ? (@.kind == "user_message").text')::text`;
  const patterns = terms.map((term) => sql`(${term}::text)`);
  const overlap = tx
    .select({ hits: sql<number>`count(*)::integer`.as("hits") })
    .from(sql`(values ${sql.join(patterns, sql`, `)}) as topic(pattern)`)
    .where(sql`${directWords} ~* topic.pattern`)
    .having(sql`count(*) > 0`)
    .as("overlap");
  // Preserve one contextual exception among the strongest matches. This is
  // a retrieval hint: the reviewer still has to cite the actual user words.
  const limited = sql`${directWords} ~* ${limitingWords}`;
  const ranked = tx
    .select({
      id: n.id,
      revision: n.revision,
      content: n.content,
      questionOrigin: n.questionOrigin,
      updatedAt: n.updatedAt,
      hits: overlap.hits,
      firstLimit: sql<number>`case when ${limited} and row_number() over
      (partition by (${limited}) order by ${overlap.hits} desc, ${n.updatedAt} desc, ${n.id}) = 1
      then 1 else 0 end`.as("first_limit"),
    })
    .from(n)
    .innerJoinLateral(overlap, sql`true`)
    .where(
      and(
        owned,
        notInArray(n.id, seedIds),
        sql`exists (select 1 from jsonb_array_elements(${n.content}->'sources') as evidence(item)
        where item->>'kind' = 'user_message' and ${candidateEvidence})`
      )
    )
    .as("dream_matches");
  const rows = await tx
    .select({
      id: ranked.id,
      revision: ranked.revision,
      content: ranked.content,
      questionOrigin: ranked.questionOrigin,
    })
    .from(ranked)
    .orderBy(
      desc(ranked.firstLimit),
      desc(ranked.hits),
      desc(ranked.updatedAt),
      ranked.id
    )
    .limit(room);
  return [
    ...seeds,
    ...rows.flatMap((row) =>
      row.content
        ? [
            {
              id: row.id,
              revision: row.revision,
              ...row.content,
              questionOrigin: row.questionOrigin,
            },
          ]
        : []
    ),
  ];
}
