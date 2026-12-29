// All settings come from environment variables (or .env), so no secrets live in code.
import "dotenv/config";

const num = (name, def) => (process.env[name] !== undefined ? Number(process.env[name]) : def);

const isProd = process.env.NODE_ENV === "production";

export const config = {
  isProd,
  port: num("PORT", 8000),
  store: process.env.STORE ?? "mongo", // "mongo" or "memory" (memory = no database needed, data lost on restart)
  mongoUri: process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/hirelens",
  seedOnStart: process.env.SEED_ON_START === "true", // creates a demo user with the sample data

  // Auth
  jwtSecret: process.env.JWT_SECRET ?? (isProd ? "" : "dev-only-secret-change-me-dev-only-secret"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "1d",
  bcryptRounds: num("BCRYPT_ROUNDS", 10),
  demoEmail: process.env.DEMO_EMAIL ?? "demo@hirelens.dev",
  demoPassword: process.env.DEMO_PASSWORD ?? "demo12345",

  // LLM: any OpenAI-compatible provider (Groq, OpenAI, Gemini, ...)
  llmApiKey: process.env.LLM_API_KEY ?? "",
  llmBaseUrl: process.env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1",
  llmModel: process.env.LLM_MODEL ?? "",
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 20000),
  llmMaxAttempts: num("LLM_MAX_ATTEMPTS", 3),
  priceInPerM: num("PRICE_IN_PER_M", 0), // USD per 1M input tokens (from your provider's pricing page)
  priceOutPerM: num("PRICE_OUT_PER_M", 0),

  // Embeddings. "api" = OpenAI-compatible endpoint (required on Vercel); "local" = MiniLM on CPU.
  embeddingProvider: process.env.EMBEDDING_PROVIDER ?? (process.env.EMBEDDING_API_KEY ? "api" : "local"),
  embeddingApiKey: process.env.EMBEDDING_API_KEY ?? "",
  embeddingBaseUrl: process.env.EMBEDDING_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai/",
  embeddingModel: process.env.EMBEDDING_MODEL ?? "gemini-embedding-001",
  embeddingBatchSize: num("EMBEDDING_BATCH_SIZE", 50),
  localEmbeddingModel: process.env.LOCAL_EMBEDDING_MODEL ?? "Xenova/all-MiniLM-L6-v2",
  localModelPath: process.env.LOCAL_MODEL_PATH ?? "", // optional: load local model files from disk

  // RAG. MiniLM embeds at most 256 tokens, so chunks stay below that.
  chunkTokens: num("CHUNK_TOKENS", 200),
  chunkOverlap: num("CHUNK_OVERLAP", 40),
  topK: num("TOP_K", 5),
  minScore: num("MIN_SCORE", 0.3), // cosine similarity threshold, tuned with eval/eval.js
  retrievalMode: process.env.RETRIEVAL_MODE ?? "hybrid", // "hybrid" (vector + BM25) or "vector"
  maxUploadMb: num("MAX_UPLOAD_MB", 4), // Vercel rejects request bodies over 4.5 MB

  rateLimitAsk: num("RATE_LIMIT_ASK_PER_MIN", 10),
  rateLimitAuth: num("RATE_LIMIT_AUTH_PER_15MIN", 20),
  scoreConcurrency: num("SCORE_CONCURRENCY", 3),
  rateLimitScore: num("RATE_LIMIT_SCORE_PER_MIN", 5),
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:5173")
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, "")),

  defaultRubric: {
    Python: 0.25,
    "LLMs, RAG and prompt engineering": 0.3,
    "REST APIs and backend (Express/FastAPI)": 0.25,
    "SQL and databases": 0.2,
  },
};

/** Fail fast on startup instead of failing on the first request. */
export function validateConfig() {
  const problems = [];
  if (!["mongo", "memory"].includes(config.store)) problems.push("STORE must be 'mongo' or 'memory'");
  if (config.store === "mongo" && !config.mongoUri) problems.push("MONGODB_URI is required when STORE=mongo");
  if (!config.jwtSecret || config.jwtSecret.length < 32) problems.push("JWT_SECRET must be at least 32 characters");
  // [HL-SEC-01] On Vercel, never fall back to the public development secret: anyone could forge tokens with it.
  if (process.env.VERCEL && !process.env.JWT_SECRET) problems.push("On Vercel set JWT_SECRET (the development secret is public)");
  if (config.chunkOverlap >= config.chunkTokens) problems.push("CHUNK_OVERLAP must be smaller than CHUNK_TOKENS");
  if (config.embeddingProvider === "local" && config.chunkTokens > 256) problems.push("CHUNK_TOKENS must be <= 256 (MiniLM's input limit)");
  if (!["api", "local"].includes(config.embeddingProvider)) problems.push("EMBEDDING_PROVIDER must be 'api' or 'local'");
  if (config.embeddingProvider === "api" && !config.embeddingApiKey) problems.push("EMBEDDING_API_KEY is required when EMBEDDING_PROVIDER=api");
  if (process.env.VERCEL && config.embeddingProvider !== "api") problems.push("On Vercel set EMBEDDING_PROVIDER=api (the local model is too large for serverless functions)");
  if (process.env.VERCEL && config.store !== "mongo") problems.push("On Vercel set STORE=mongo (memory is lost between function calls)");
  if (problems.length) throw new Error(`Invalid configuration:\n- ${problems.join("\n- ")}`);
  const warnings = [];
  if (!config.llmApiKey || !config.llmModel) warnings.push("LLM_API_KEY/LLM_MODEL not set: /ask and /score will return 503");
  if (!process.env.JWT_SECRET) warnings.push("JWT_SECRET not set: using a development secret");
  return warnings;
}
