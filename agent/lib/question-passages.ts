// These are request words, independent of the type or issuer of the document.
const scaffolding = new Set(
  `what which when where who how much many is are was were be can would could
  did does the this that these those an of for at in on it as to by or our its
  my and with from any about document filing report find show tell me please
  공시 보고서 자료 해당 이번 확인 알려줘 알려주세요 보여줘 찾아줘 어떤 어떻게
  무엇 언제 누가 어디 얼마 얼마나 있는지 나오는지 여부 하는지 했는지 대해
  기재된 밝힌 찾고 내용에서 나와 나왔어 있나요 그 이 및 의 에 와 과 는 은 을 를`.split(
    /\s+/u
  )
);

function tokens(text: string) {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+|[%‰\p{Sc}]/gu) ?? []
  );
}

function queryTerms(question: string) {
  const words = tokens(question).map((word) => {
    const stem = word.replace(
      /(?:에서는|에서|으로|은|는|이|가|을|를|의|와|과)$/u,
      ""
    );
    return stem || word;
  });
  return [...new Set(words.filter((word) => !scaffolding.has(word)))].slice(
    0,
    16
  );
}

const normalize = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

function fieldStrength(text: string, words: readonly string[]) {
  const joined = normalize(text);
  const base = joined.replace(/\([^()]{1,80}\)/gu, "");
  // Preserve short units and ticker boundaries. "원" does not match "백만원",
  // and a Latin term such as "rate" does not match part of another word.
  const exact = new Set(tokens(text));
  const short = new Set(
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}]+|\d+|[%‰\p{Sc}]/gu)
  );
  return words.map((word) => {
    if (exact.has(word) || (word.length === 1 && short.has(word))) return 2;
    return word.length > 1 &&
      /[가-힣]/u.test(word) &&
      (joined.includes(word) || base.includes(word))
      ? 1
      : 0;
  });
}

export function selectQuestionPassages(
  blocks: readonly string[],
  questions: readonly string[],
  maxPassages: number,
  maxPassageLength: number,
  groupRows?: (
    documents: readonly string[],
    selected: readonly string[]
  ) => { rows: readonly string[]; text: string }[]
) {
  const terms = questions.map(queryTerms);
  const words = [...new Set(terms.flat())];
  const documents = [
    ...new Set(
      blocks.filter((text) => text.trim() && text.length <= maxPassageLength)
    ),
  ];
  // A bare title/column caption that also prefixes actual data rows cannot
  // independently support an answer. The source adapter keeps it on the row.
  const headings = new Set(
    documents.flatMap((text) =>
      text
        .split("\n")
        .slice(0, -1)
        .map((line) => line.trim())
    )
  );
  const frequency = words.map(() => 0);
  const rows = documents
    .filter((text) => !headings.has(text.trim()))
    .map((text) => {
      const visible = text.replaceAll(/\]\([^\n)]+\)/gu, "]");
      const lastLine = visible.slice(visible.lastIndexOf("\n") + 1);
      const table = lastLine.includes("|");
      const cells = table ? lastLine.split("|") : [];
      const label = cells
        .slice(0, Math.min(2, cells.length - 1))
        .filter((cell) => cell.trim().length <= 70)
        .join(" ");
      const contextHits = fieldStrength(visible, words);
      const rowHits = table ? fieldStrength(lastLine, words) : contextHits;
      const labelHits = table ? fieldStrength(label, words) : [];
      const hasMeasuredValue = cells.slice(1).some((cell) => /\d/u.test(cell));
      const labelWeight = hasMeasuredValue ? 6 : 3;
      const evidence = new Map<string, number>();
      for (const [index, word] of words.entries()) {
        if (!contextHits[index]) continue;
        frequency[index] = (frequency[index] ?? 0) + 1;
        evidence.set(
          word,
          (contextHits[index] ?? 0) +
            3 * (rowHits[index] ?? 0) +
            labelWeight * (labelHits[index] ?? 0)
        );
      }
      return { text, evidence };
    });
  const weights = new Map(
    words.map((word, i) => [
      word,
      1 + Math.log((rows.length + 1) / ((frequency[i] ?? 0) + 1)),
    ])
  );
  const facets = terms.map((query) => {
    const distinct = query.filter((word) =>
      terms.every(
        (other) =>
          other === query ||
          !other.some(
            (term) => term === word || (word.length >= 2 && term.includes(word))
          )
      )
    );
    // If a question introduces a different subtopic, a shared company name,
    // period or template phrase alone must not count as a matching passage.
    const required = distinct.length ? distinct : query;
    const ranked = rows
      .flatMap(({ text, evidence }) => {
        const needed = required.filter((word) => evidence.has(word));
        // One stray keyword out of several different requested concepts only
        // identifies a topic. Allow lexically partial evidence from different
        // rows, but don't turn an issuer or year in isolation into an answer.
        if (needed.length < Math.min(2, Math.ceil(required.length / 2)))
          return [];
        const hits = query.filter((word) => evidence.has(word));
        const score = hits.reduce(
          (sum, word) =>
            sum + (weights.get(word) ?? 1) * (evidence.get(word) ?? 0),
          0
        );
        return [{ text, hits, score }];
      })
      .toSorted((a, b) => b.score - a.score);
    return {
      query,
      ranked,
      covered: new Set<string>(),
      indexes: new Set<number>(),
    };
  });

  const passages: string[] = [];
  function take(
    facet: (typeof facets)[number],
    candidate: (typeof facet.ranked)[number]
  ) {
    let index = passages.indexOf(candidate.text);
    if (index < 0) {
      if (passages.length >= maxPassages) return;
      passages.push(candidate.text);
      index = passages.length - 1;
    }
    facet.indexes.add(index);
    for (const hit of candidate.hits) facet.covered.add(hit);
  }

  // Give every question its strongest candidate before spending the shared
  // budget on supplemental evidence. Keep the exact source string just once.
  for (const facet of facets) {
    const best = facet.ranked[0];
    if (best) take(facet, best);
  }
  for (const facet of facets) {
    for (const row of facet.ranked) {
      if (row.hits.some((word) => !facet.covered.has(word))) take(facet, row);
    }
  }
  // Keep a close alternative for ambiguous matches (e.g. the same measure in
  // two scopes). Do not spend a spare slot on an unrelated representative row.
  for (const facet of facets) {
    if (passages.length >= maxPassages) break;
    const first = facet.ranked[0];
    if (!first) continue;
    const alternate = facet.ranked.find(
      (row) => !passages.includes(row.text) && row.score >= first.score * 0.7
    );
    if (alternate) take(facet, alternate);
  }
  if (!passages.length)
    passages.push(
      ...(rows.length ? rows.map((r) => r.text) : documents).slice(
        0,
        maxPassages
      )
    );
  const groups = groupRows
    ? groupRows(
        rows.map((r) => r.text),
        passages
      )
    : passages.map((text) => ({ rows: [text], text }));
  const locations = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const row of group.rows) locations.set(row, index);
  });
  const questionMatches = facets.map((facet, i) => {
    const indexes = new Set<number>();
    const hits = new Set<string>();
    const best = facet.ranked[0];
    // Widening a table excerpt can surface an equally (or complementarily)
    // relevant row next to another question's anchor. Remap using the row's
    // actual evidence; incidental words anywhere in a bundle do not count.
    if (best && facet.indexes.size) {
      for (const candidate of facet.ranked) {
        const at = locations.get(candidate.text);
        if (at === undefined) continue;
        const original = passages.indexOf(candidate.text);
        const addsEvidence = candidate.hits.some((term) => !hits.has(term));
        if (
          facet.indexes.has(original) ||
          (groupRows && (candidate.score >= best.score * 0.65 || addsEvidence))
        ) {
          indexes.add(at);
          for (const word of candidate.hits) hits.add(word);
        }
      }
    }
    const missing = facet.query.filter((word) => !hits.has(word)).slice(0, 4);
    const match = {
      question: questions[i] ?? "",
      passageIndexes: [...indexes].toSorted((a, b) => a - b),
    };
    return indexes.size > 0 && missing.length > 0
      ? Object.assign(match, { missingTerms: missing })
      : match;
  });
  const matched = questionMatches.every((m) => m.passageIndexes.length > 0);
  return {
    passages: groups.map((group) => group.text),
    matched,
    coversFocus:
      matched && questionMatches.every((m) => !("missingTerms" in m)),
    truncated:
      locations.size < documents.length || documents.length < blocks.length,
    questionMatches,
  };
}
