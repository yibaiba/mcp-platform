export type LexicalToolDoc = {
  toolId: string;
  name: string;
  exposedName: string;
  title?: string;
  description?: string;
  parameterNames: string[];
};

export type LexicalHit = {
  toolId: string;
  score: number;
};

const CJK_RUN = /[\u4e00-\u9fff]+/g;
const LATIN_WORD = /[a-z0-9]+/g;

/** Tokenizes English (camelCase/snake_case aware) and CJK (unigrams + bigrams) text deterministically. */
export function tokenizeText(raw: string): string[] {
  if (!raw) return [];
  const tokens: string[] = [];
  const expanded = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  for (const match of expanded.matchAll(LATIN_WORD)) tokens.push(match[0]);
  for (const match of raw.matchAll(CJK_RUN)) {
    const run = match[0];
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]!);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function countTokens(tokens: string[]) {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

export function parameterNamesFromDefinition(definition: Record<string, unknown>): string[] {
  const schema = definition.inputSchema;
  if (!schema || typeof schema !== 'object') return [];
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object') return [];
  return Object.keys(properties as Record<string, unknown>);
}

/**
 * Deterministic zero-config lexical/BM25-weighted tool ranker.
 * Returns scores normalized to (0, 1] so existing `minScore` thresholds apply naturally.
 */
export function searchToolsLexically(
  docs: readonly LexicalToolDoc[],
  input: { query: string; minScore: number | null; limit: number },
): LexicalHit[] {
  if (!docs.length || input.limit <= 0) return [];
  const queryNorm = input.query.trim().toLowerCase();
  const queryTokens = [...new Set(tokenizeText(input.query))];
  if (!queryTokens.length) return [];

  const prepared = docs.map((doc) => {
    const nameTokens = countTokens(
      tokenizeText(`${doc.name} ${doc.exposedName} ${doc.title ?? ''}`),
    );
    const paramTokens = countTokens(tokenizeText(doc.parameterNames.join(' ')));
    const descTokens = countTokens(tokenizeText(doc.description ?? ''));
    const allTerms = new Set([...nameTokens.keys(), ...paramTokens.keys(), ...descTokens.keys()]);
    const length =
      [...nameTokens.values()].reduce((a, b) => a + b, 0) +
      [...paramTokens.values()].reduce((a, b) => a + b, 0) +
      [...descTokens.values()].reduce((a, b) => a + b, 0);
    return {
      doc,
      nameTokens,
      paramTokens,
      descTokens,
      allTerms,
      length: Math.max(length, 1),
      haystackName: `${doc.name} ${doc.exposedName} ${doc.title ?? ''}`.toLowerCase(),
      haystackDesc: (doc.description ?? '').toLowerCase(),
    };
  });

  const avgLen =
    prepared.reduce((sum, item) => sum + item.length, 0) / Math.max(prepared.length, 1);
  const docCount = prepared.length;
  const df = new Map<string, number>();
  for (const token of queryTokens) {
    let seen = 0;
    for (const item of prepared) if (item.allTerms.has(token)) seen++;
    df.set(token, seen);
  }

  const k1 = 1.2;
  const b = 0.5;
  const maxFieldWeight = 3.0;
  let idealSum = 0;
  const idfs = new Map<string, number>();
  for (const token of queryTokens) {
    const n = df.get(token) ?? 0;
    // Smooth IDF that stays strictly positive even in 1-tool catalogs.
    const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5)) + 0.5;
    idfs.set(token, idf);
    idealSum += idf * ((maxFieldWeight * (k1 + 1)) / (maxFieldWeight + k1));
  }

  const hits: LexicalHit[] = [];
  for (const item of prepared) {
    let rawScore = 0;
    let matchedTerms = 0;
    for (const token of queryTokens) {
      const tf =
        (item.nameTokens.get(token) ?? 0) * 3.0 +
        (item.paramTokens.get(token) ?? 0) * 1.5 +
        (item.descTokens.get(token) ?? 0) * 1.0;
      if (tf <= 0) continue;
      matchedTerms++;
      const idf = idfs.get(token)!;
      const denom = tf + k1 * (1 - b + b * (item.length / Math.max(avgLen, 1)));
      rawScore += idf * ((tf * (k1 + 1)) / denom);
    }

    const nameContains = queryNorm.length >= 2 && item.haystackName.includes(queryNorm);
    const descContains = queryNorm.length >= 2 && item.haystackDesc.includes(queryNorm);
    if (matchedTerms === 0 && !nameContains && !descContains) continue;

    let normalized = idealSum > 0 ? Math.min(1, rawScore / idealSum) : 0;
    if (nameContains) normalized = Math.min(1, Math.max(normalized, 0.75) + 0.15);
    else if (descContains) normalized = Math.min(1, Math.max(normalized, 0.45) + 0.1);
    const score = Number(normalized.toFixed(6));

    if (input.minScore !== null && score < input.minScore) continue;
    hits.push({ toolId: item.doc.toolId, score });
  }

  hits.sort((a, b) => b.score - a.score || a.toolId.localeCompare(b.toolId));
  return hits.slice(0, input.limit);
}
