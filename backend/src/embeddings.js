// Sentence embeddings, two interchangeable providers:
//   api   - any OpenAI-compatible /embeddings endpoint (default: Google Gemini, free tier). Used on Vercel,
//           because the local model's ONNX runtime (~550 MB) exceeds Vercel's 250 MB function size limit.
//   local - all-MiniLM-L6-v2 via Transformers.js on CPU. Free, no key; good for local development.
import OpenAI from "openai";
import { config } from "./config.js";
import { withRetry } from "./llm.js";

const isApi = () => config.embeddingProvider === "api";

/** Identifies the vector space. Stored on every chunk, so vectors from different models are never compared. */
export const embeddingSpace = () => (isApi() ? `api:${config.embeddingModel}` : `local:${config.localEmbeddingModel}`);

// ---------- api provider ----------
let apiClient = null;
const getApiClient = () => (apiClient ??= new OpenAI({ apiKey: config.embeddingApiKey,
  baseURL: config.embeddingBaseUrl, timeout: config.llmTimeoutMs, maxRetries: 0 }));

async function embedApi(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += config.embeddingBatchSize) { // batch to respect request limits
    const batch = texts.slice(i, i + config.embeddingBatchSize);
    const resp = await withRetry(() => getApiClient().embeddings.create({ model: config.embeddingModel, input: batch }));
    const sorted = [...resp.data].sort((a, b) => a.index - b.index);
    out.push(...sorted.map((d) => normalize(d.embedding)));
  }
  return out;
}

// ---------- local provider (loaded only when used, so it never ships to Vercel) ----------
let localPromise = null;
async function local() {
  localPromise ??= (async () => {
    let hf;
    try {
      hf = await import("@huggingface/transformers");
    } catch {
      // [HL-FIX-01] transformers is now a devDependency, so Vercel (npm ci --omit=dev) never installs the 548 MB model.
      throw new Error("EMBEDDING_PROVIDER=local needs the dev dependency @huggingface/transformers (run npm install)");
    }
    if (config.localModelPath) {
      hf.env.localModelPath = config.localModelPath;
      hf.env.allowRemoteModels = false;
    }
    const [extractor, tokenizer] = await Promise.all([
      hf.pipeline("feature-extraction", config.localEmbeddingModel, { dtype: "fp32" }),
      hf.AutoTokenizer.from_pretrained(config.localEmbeddingModel),
    ]);
    return { extractor, tokenizer };
  })();
  return localPromise;
}

async function embedLocal(texts) {
  const { extractor } = await local();
  const out = await extractor(texts, { pooling: "mean", normalize: true });
  return out.tolist();
}

// ---------- public API ----------
/** Embed texts into unit-length vectors (so cosine similarity is a dot product). */
export async function embed(texts) {
  if (!texts.length) return [];
  return isApi() ? embedApi(texts) : embedLocal(texts);
}

/**
 * Tokens the embedding model sees. Local: MiniLM's exact WordPiece count (it truncates past 256 tokens).
 * API: ~4 characters per token. API models accept thousands of tokens, so an estimate is enough to size chunks.
 */
export async function countTokens(text) {
  if (isApi()) return Math.max(1, Math.ceil(text.length / 4));
  const { tokenizer } = await local();
  return tokenizer.encode(text, { add_special_tokens: false }).length;
}

function normalize(v) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

export function cosine(a, b) {
  if (a.length !== b.length) return -1; // different vector spaces: never a match
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
