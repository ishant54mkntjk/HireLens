// Hybrid retrieval: semantic (vector) search + BM25 keyword search, merged with Reciprocal Rank Fusion.
import { config } from "./config.js";
import { bm25Scores } from "./bm25.js";
import { cosine, embed, embeddingSpace } from "./embeddings.js";
import { getStore } from "./store.js";

const RRF_K = 60;
const KEYWORD_REL_MIN = 0.5; // keep keyword-only hits scoring at least 50% of the best keyword hit

/**
 * vector: keep chunks with cosine similarity >= minScore, best first.
 * hybrid: a chunk is kept if it is semantically close (>= minScore) OR shares a real keyword with the
 *         question, and results are ordered by RRF. This fixes exact-term questions like "hackathon"
 *         that a small embedding model misses.
 * In production with many documents, the vector part would move to MongoDB Atlas Vector Search.
 */
export async function retrieve(question, { ownerId, k = config.topK, minScore = config.minScore, filter = {},
  mode = config.retrievalMode, store = getStore() } = {}) {
  const space = embeddingSpace();
  // Always scoped to one user, and only vectors from the current embedding model are comparable.
  const chunks = (await store.getChunks({ ...filter, ownerId })).filter((c) => c.space === space);
  if (!chunks.length) return [];
  const [q] = await embed([question]);

  const scored = chunks.map((c) => ({ ...c, vectorScore: cosine(q, c.embedding) }));
  let hits;
  if (mode === "vector") {
    hits = scored.filter((c) => c.vectorScore >= minScore).sort((a, b) => b.vectorScore - a.vectorScore);
  } else {
    const kw = bm25Scores(question, scored.map((c) => c.text));
    scored.forEach((c, i) => { c.keywordScore = kw[i]; });
    const rank = (key) => new Map([...scored].sort((a, b) => b[key] - a[key]).map((c, i) => [c.chunkId, i]));
    const vecRank = rank("vectorScore");
    const kwRank = rank("keywordScore");
    // Keyword-only matches must be strong relative to the best keyword match, so a chunk that only
    // shares a generic word like "built" doesn't sneak into the context.
    const bestKw = Math.max(0, ...kw);
    hits = scored
      .filter((c) => c.vectorScore >= minScore || (c.keywordScore > 0 && c.keywordScore >= KEYWORD_REL_MIN * bestKw))
      .map((c) => ({ ...c, rrf: 1 / (RRF_K + vecRank.get(c.chunkId))
        + (c.keywordScore > 0 ? 1 / (RRF_K + kwRank.get(c.chunkId)) : 0) }))
      .sort((a, b) => b.rrf - a.rrf);
  }

  return hits.slice(0, k).map(({ embedding, ...c }) => {
    const semantic = c.vectorScore >= minScore;
    const keyword = (c.keywordScore ?? 0) > 0 && mode !== "vector";
    return { ...c, score: Number(c.vectorScore.toFixed(3)),
      match: semantic && keyword ? "both" : keyword ? "keyword" : "semantic" };
  });
}

export const buildContext = (hits) => hits.map((h) => `[${h.docId} p.${h.page}]\n${h.text}`).join("\n\n");
