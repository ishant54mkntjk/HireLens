// BM25 keyword scoring (the ranking function behind Elasticsearch), small enough to explain line by line.
const STOPWORDS = new Set(`a an and are as at be by can candidate candidates did do does for from has have
how in is it job of on or role the their this to was what which who whom with worked works`.split(/\s+/));

export const tokenize = (text) =>
  (text.toLowerCase().match(/[a-z0-9+#.]+/g) ?? []).filter((t) => !STOPWORDS.has(t));

/** Score every document against the query. Returns an array of scores in the same order as docs. */
export function bm25Scores(query, docs, { k1 = 1.5, b = 0.75 } = {}) {
  const tokenized = docs.map(tokenize);
  const N = docs.length;
  const avgLen = tokenized.reduce((s, d) => s + d.length, 0) / (N || 1);
  const df = new Map(); // in how many docs each term appears
  for (const doc of tokenized) for (const t of new Set(doc)) df.set(t, (df.get(t) ?? 0) + 1);

  const terms = [...new Set(tokenize(query))];
  return tokenized.map((doc) => {
    const tf = new Map();
    for (const t of doc) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5)); // rare terms count more
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (doc.length / avgLen)));
    }
    return score;
  });
}
