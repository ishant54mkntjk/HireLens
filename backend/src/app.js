// HireLens REST API (Express). Layers: routes (HTTP + validation) -> services (rag, scoring, ingest, auth) -> store.
import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import helmet from "helmet";
import multer from "multer";
import OpenAI from "openai";
import { z } from "zod";
import { AuthError, login, register, requireAuth } from "./auth.js";
import { config } from "./config.js";
import { deleteDoc, makeDocId, upsertPdf } from "./ingest.js";
import { LLMNotConfiguredError } from "./llm.js";
import { answer } from "./rag.js";
import { NotFoundError, rankCandidates, scoreCandidate } from "./scoring.js";
import { seedSamples } from "./seed.js";
import { ensureStore, getStore } from "./store.js";

const KINDS = ["resume", "jd"];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
});

// ---- request schemas (zod) ----
const RegisterBody = z.object({
  name: z.string().trim().min(2).max(60),
  email: z.string().trim().email().max(120),
  password: z.string().min(8).max(72), // bcrypt only uses the first 72 bytes
});
const LoginBody = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(72) });
const AskBody = z.object({
  question: z.string().trim().min(3).max(500),
  kind: z.enum(KINDS).nullable().default("resume"),
});
const RubricSchema = z.record(z.string().max(80), z.number().nonnegative().max(1000)).optional();
const ScoreBody = z.object({ doc_id: z.string().min(1).max(100), rubric: RubricSchema });
const RankBody = z.object({
  rubric: RubricSchema,
  must_have: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
});

const limiter = (perWindow, windowMs = 60_000, keyByUser = true) => rateLimit({
  windowMs, limit: perWindow, standardHeaders: "draft-8", legacyHeaders: false,
  // Per user when logged in (fair across shared IPs), otherwise per IP.
  ...(keyByUser && { keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip) }),
  message: { detail: `Rate limit exceeded: ${perWindow} per ${Math.round(windowMs / 60_000)} minute(s)` },
});

// Express 5 forwards rejected promises from async handlers to the error handler automatically.
export function createApp() {
  const app = express();
  app.set("trust proxy", 1); // behind Render/Vercel proxies, so rate limits see the real client IP
  app.use(helmet());
  app.use(cors({ origin: config.corsOrigins }));
  app.use(express.json({ limit: "100kb" }));
  app.use(async (_req, _res, next) => { // lazy DB connection (serverless-friendly), reused across requests
    try { await ensureStore(); next(); } catch (err) { next(err); }
  });
  app.use((req, res, next) => { // request id + one log line per request
    req.id = randomUUID();
    res.setHeader("X-Request-Id", req.id);
    const t0 = performance.now();
    res.on("finish", () => {
      if (process.env.NODE_ENV !== "test") {
        console.log(JSON.stringify({ id: req.id, method: req.method, path: req.path, status: res.statusCode,
          ms: Math.round(performance.now() - t0), user: req.user?.id }));
      }
    });
    next();
  });

  // ---- public ----
  app.get("/health", async (_req, res) => {
    const dbOk = await getStore().ping().catch(() => false);
    res.status(dbOk ? 200 : 503).json({ status: dbOk ? "ok" : "degraded", db: dbOk,
      llm_configured: Boolean(config.llmApiKey && config.llmModel) });
  });

  const authLimiter = limiter(config.rateLimitAuth, 15 * 60_000, false); // slows down password guessing
  app.post("/auth/register", authLimiter, async (req, res) => {
    res.status(201).json(await register(RegisterBody.parse(req.body)));
  });
  app.post("/auth/login", authLimiter, async (req, res) => {
    res.json(await login(LoginBody.parse(req.body)));
  });

  // ---- everything below needs a valid JWT ----
  app.use(requireAuth);

  app.get("/auth/me", (req, res) => res.json({ user: req.user }));

  app.post("/ingest", limiter(30), upload.single("file"), async (req, res) => {
    const kind = req.body?.kind ?? "resume";
    if (!KINDS.includes(kind)) return res.status(400).json({ detail: `kind must be one of ${KINDS}` });
    const file = req.file;
    if (!file || !file.originalname.toLowerCase().endsWith(".pdf")) {
      return res.status(400).json({ detail: "Only PDF files are supported" });
    }
    if (file.buffer.subarray(0, 5).toString() !== "%PDF-") { // check content, not just the extension
      return res.status(400).json({ detail: "File is not a valid PDF" });
    }
    const docId = makeDocId(file.originalname); // safe id: never trust the uploaded filename
    let result;
    try {
      result = await upsertPdf(file.buffer, { ownerId: req.user.id, docId, kind });
    } catch (err) {
      // [HL-SEC-03] Log the real parser/embedding error server-side; send the client only a safe message
      // (raw errors can expose library internals, file paths or provider details).
      console.error(JSON.stringify({ id: req.id, error: err.message, stack: err.stack }));
      const detail = err.message.startsWith("No extractable text") ? err.message : "Could not read this PDF";
      return res.status(422).json({ detail, request_id: req.id });
    }
    await getStore().upsertDocument({ ownerId: req.user.id, docId, kind, filename: file.originalname, chunks: result.chunks });
    res.json(result);
  });

  app.post("/samples", limiter(3), async (req, res) => {
    const results = await seedSamples({ ownerId: req.user.id, quiet: true });
    res.json({ loaded: results.length, documents: results });
  });

  app.get("/documents", async (req, res) => {
    const kind = KINDS.includes(req.query.kind) ? req.query.kind : undefined;
    const docs = await getStore().listDocuments(req.user.id, kind);
    res.json(docs.map((d) => ({ doc_id: d.docId, kind: d.kind, filename: d.filename, chunks: d.chunks,
      updated_at: d.updatedAt })));
  });

  app.delete("/documents/:docId", async (req, res) => {
    const removed = await deleteDoc(req.user.id, req.params.docId);
    if (!removed) return res.status(404).json({ detail: "Unknown doc_id" });
    await getStore().deleteDocument(req.user.id, req.params.docId);
    res.json({ doc_id: req.params.docId, deleted_chunks: removed });
  });

  app.post("/ask", limiter(config.rateLimitAsk), async (req, res) => {
    const body = AskBody.parse(req.body);
    res.json(await answer(body.question, { ownerId: req.user.id, kind: body.kind }));
  });

  app.post("/score", limiter(config.rateLimitScore), async (req, res) => {
    const body = ScoreBody.parse(req.body);
    res.json(await scoreCandidate(req.user.id, body.doc_id, body.rubric));
  });

  // Keyword gate (must-have terms) first, then weighted LLM scoring of the remaining candidates.
  app.post("/rank", limiter(2), async (req, res) => {
    const body = RankBody.parse(req.body ?? {});
    res.json(await rankCandidates(req.user.id, { rubric: body.rubric, mustHave: body.must_have }));
  });

  app.get("/stats", async (req, res) => {
    res.json(await getStore().stats(req.user.id));
  });

  app.use((req, res) => res.status(404).json({ detail: "Not found" }));

  // Central error handler: map known errors to clear HTTP status codes; never leak stack traces.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof z.ZodError) return res.status(422).json({ detail: err.issues });
    if (err instanceof AuthError) return res.status(401).json({ detail: err.message });
    if (err.code === "DUPLICATE_EMAIL") return res.status(409).json({ detail: err.message });
    if (err instanceof multer.MulterError) return res.status(413).json({ detail: err.message });
    if (err instanceof NotFoundError) return res.status(404).json({ detail: err.message });
    if (err instanceof RangeError) return res.status(400).json({ detail: err.message });
    if (err instanceof LLMNotConfiguredError) return res.status(503).json({ detail: err.message });
    if (err.type === "entity.parse.failed") return res.status(400).json({ detail: "Malformed JSON body" });
    if (err instanceof OpenAI.APIError) {
      // Reached only after retries are used up, or for errors that are not worth retrying.
      return res.status(502).json({ detail: `LLM provider error: ${err.status ?? err.constructor.name}` });
    }
    console.error(JSON.stringify({ id: req.id, error: err.message, stack: err.stack }));
    res.status(500).json({ detail: "Internal server error", request_id: req.id });
  });

  return app;
}
