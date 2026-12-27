# HireLens

**RAG-based resume screening with cited answers and verified, weighted scores.**
Built with the MERN stack: MongoDB, Express, React and Node.js.

**Multi-user and authenticated:** each recruiter signs up, logs in with a JWT, and only ever sees their own
resumes, answers and stats.

Recruiters screening many resumes either skim (inconsistent) or keyword-filter (misses good people).
HireLens lets you upload a job description and resumes as PDFs, then:

1. **Ask questions** like *"Who has built AI agents?"*. Answers come only from the documents, with
   citations like `[resume_kavya_nair p.1]`, or an explicit *"Not found in the provided documents."*
2. **Shortlist by must-have keywords** (e.g. `Python, FastAPI`): a cheap, exact keyword gate runs first, and
   candidates missing any term are excluded before any AI tokens are spent.
3. **Rank the remaining candidates against a weighted rubric** (e.g. Python 25%, LLMs/RAG 30%, APIs 25%, SQL 20%).
   Every skill score needs an exact quote from the resume, and the code checks that the quote really
   exists. **No proof, no points.**
4. **Measure it**: an evaluation script reports retrieval quality, faithfulness, latency, tokens and cost.

Scores are decision support: a human makes the final call.

## Architecture

```
React + Vite (TS) ──REST/JSON + JWT──▶ Node 22 + Express 5   (helmet, cors, zod, request ids, central error handler)
                                  │
  POST /auth/register, /auth/login   zod ─▶ bcrypt (10 rounds) ─▶ JWT (HS256, 1 day); rate-limited 20 / 15 min
  every other route                  requireAuth ─▶ req.user ─▶ ALL queries filtered by ownerId (tenant isolation)

  POST /ingest  multer (PDF, 5 MB) ─▶ pdf-parse ─▶ clean
                ─▶ chunk: 200 tokens, 40 overlap, counted with the MiniLM tokenizer
                ─▶ SHA-256 per chunk ─▶ embed only NEW chunks (Gemini embeddings API, or local MiniLM)
                ─▶ MongoDB `chunks` (text, page, kind, embedding[384]) ─▶ delete stale chunks
  POST /ask     zod ─▶ express-rate-limit (10/min)
                ─▶ hybrid retrieval: cosine similarity + BM25 keywords, merged with Reciprocal Rank Fusion
                ─▶ relevance gate (similarity ≥ 0.30 or keyword match); nothing left ─▶ "Not found", no LLM call
                ─▶ grounded prompt with citations ─▶ LLM via openai SDK (Groq/OpenAI/Gemini)
                   temperature 0 · 20 s timeout · retry with exponential backoff + jitter on 429/5xx/timeouts
                ─▶ answer + sources + latency/tokens/cost ─▶ MongoDB `querylogs`
  POST /score   per rubric skill: retrieve from that resume only ─▶ ONE LLM call for all skills (JSON mode)
                ─▶ zod validation ─▶ verify each evidence quote ─▶ weighted total
  POST /rank    must-have keyword gate (whole-term regex, no LLM) ─▶ excluded list with missing terms
                ─▶ /score the rest in parallel, max 3 at a time (stays inside LLM rate limits) ─▶ shortlist
  GET  /stats   MongoDB aggregation pipeline: avg, p50/p95 ($percentile), tokens, cost, answered rate
```

| Layer | Choice | Why |
|---|---|---|
| API | Express 5 + zod | Familiar, minimal; zod validates requests and LLM JSON |
| Auth | bcryptjs + jsonwebtoken | Stateless JWT, algorithm pinned to HS256, per-user data isolation |
| PDF | pdf-parse | Per-page text, pure JavaScript |
| Embeddings | Gemini `gemini-embedding-001` (API) or all-MiniLM-L6-v2 via Transformers.js (local) | API on Vercel; local is free and offline for development. Each chunk records which model embedded it |
| Database | MongoDB (Mongoose) | Documents, chunks with embeddings, query logs |
| Vector search | Cosine similarity in Node | Simple and exact at this scale; MongoDB Atlas Vector Search for large volumes |
| Keyword search | BM25, implemented in `src/bm25.js` | Catches exact terms small embedding models miss |
| LLM | Any OpenAI-compatible API via the `openai` SDK | Swappable from `.env` |
| Reliability | Own retry with backoff, SDK timeout, express-rate-limit | Retries only transient errors; rate limits protect quota and cost |
| Frontend | React + Vite + TypeScript | Upload, ask with sources, rubric sliders, shortlist, stats |

## Run it

**Backend** (Node 20+):

```bash
cd backend
npm install
cp .env.example .env     # set MONGODB_URI, JWT_SECRET, LLM_API_KEY, LLM_MODEL
npm run seed             # creates demo@hirelens.dev / demo12345 with the sample resumes
npm run dev              # http://localhost:8000
```

No MongoDB handy? Set `STORE=memory` and `SEED_ON_START=true` in `.env`, then run `npm run dev`
and log in as `demo@hirelens.dev` / `demo12345`. Any new account can click **Load sample data**.
With `EMBEDDING_PROVIDER=local`, the first run downloads the MiniLM model (about 90 MB) from Hugging Face and then caches it.

**Frontend**:

```bash
cd frontend
npm install
npm run dev              # http://localhost:5173
```

**Tests** (no API key or database needed: in-memory store, mocked LLM): `cd backend && npm test`
32 tests cover chunking, embedding sync, BM25, hybrid retrieval, tenant isolation, auth (including forged
tokens), evidence verification, keyword shortlisting, concurrency limits, retries, validation and rate limits.

## API

| Method | Path | What it does |
|---|---|---|
| POST | `/auth/register` | `{"name","email","password"}` → `{token, user}` (public) |
| POST | `/auth/login` | `{"email","password"}` → `{token, user}` (public) |
| GET | `/auth/me` | Current user |
| GET | `/health` | DB status and whether the LLM is configured (public) |
| POST | `/samples` | Load the 10 sample PDFs into your account |
| POST | `/ingest` | Upload a PDF (`file`, `kind` = resume or jd). Re-uploads only re-embed changed chunks |
| GET | `/documents` | List indexed documents |
| DELETE | `/documents/:docId` | Remove a document and its chunks |
| POST | `/ask` | `{"question": "...", "kind": "resume" or "jd" or null}`. Rate-limited: 10/min |
| POST | `/score` | `{"doc_id": "...", "rubric": {"Python": 30, ...}}`. Rate-limited: 5/min |
| POST | `/rank` | `{"rubric": {...}, "must_have": ["Python", "FastAPI"]}`. Keyword gate, then scoring. 2/min |
| GET | `/stats` | Latency p50/p95, tokens, cost, answered rate |

All routes except `/health` and `/auth/register|login` need `Authorization: Bearer <token>`.

## Deploy (Vercel + MongoDB Atlas only)

Both the API and the React app run on **Vercel**, as two projects from the same GitHub repo. Data lives in **MongoDB Atlas**.
The API uses an **embeddings API** (Gemini, free tier) on Vercel, because the local MiniLM model's ONNX runtime
(about 550 MB) is larger than Vercel's 250 MB function limit. The backend's production install is about 120 MB.

**You need:** a GitHub repo with this code, a MongoDB Atlas account, a Vercel account, a Groq API key
(chat), and a Google AI Studio API key (embeddings).

**1. MongoDB Atlas**
1. Create a free M0 cluster.
2. Database Access: add a user and password.
3. Network Access: add `0.0.0.0/0`. Vercel has no fixed IP addresses.
4. Connect → Drivers: copy the `mongodb+srv://...` string and add the database name: `.../hirelens?retryWrites=true&w=majority`.

**2. Backend on Vercel** (Add New → Project → import the repo)
- Root Directory: `backend`. Framework preset: Other. `backend/vercel.json` already routes every path to `api/index.js` and skips the optional local model.
- Environment variables:

  | Key | Value |
  |---|---|
  | `NODE_ENV` | `production` |
  | `STORE` | `mongo` |
  | `MONGODB_URI` | your Atlas string |
  | `JWT_SECRET` | 64+ random characters: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
  | `EMBEDDING_PROVIDER` | `api` |
  | `EMBEDDING_API_KEY` | Google AI Studio key |
  | `EMBEDDING_MODEL` | `gemini-embedding-001` |
  | `LLM_API_KEY` | Groq key |
  | `LLM_MODEL` | a current Groq model id |
  | `MIN_SCORE` | from the threshold sweep below (start with `0.5` for Gemini) |
  | `CORS_ORIGINS` | your frontend URL (fill in after step 3, then redeploy) |
- Deploy, then open `https://<backend>.vercel.app/health`. You should see `{"status":"ok","db":true,...}`.

**3. Frontend on Vercel** (Add New → Project → the same repo)
- Root Directory: `frontend`. Framework preset: Vite.
- Environment variable: `VITE_API_URL` = `https://<backend>.vercel.app`
- Deploy. `frontend/vercel.json` handles SPA routing.

**4.** Put the frontend URL into the backend's `CORS_ORIGINS` and redeploy the backend.

**5. Demo data:** sign up in the app and click **Load sample data**, or run `npm run seed` locally with the
same `.env` values to create `demo@hirelens.dev` / `demo12345` in Atlas.

**6. Tune the threshold for Gemini embeddings** (locally, with the same `.env`):
`npm run eval -- --sweep --mode vector`. Pick the highest `min_score` before recall starts to drop, set it
as `MIN_SCORE` in Vercel, and keep `RETRIEVAL_MODE=hybrid`. For local MiniLM the sweep picked 0.30.

**Serverless notes:** the MongoDB connection is opened lazily and reused by warm function instances.
Uploads are capped at 4 MB, under Vercel's 4.5 MB body limit. Functions can run for up to 60 s (`/rank` scores
several candidates). Rate-limit counters live in each instance's memory, so for strict limits across instances
move them to Redis (e.g. Upstash).

Production safeguards: the server refuses to start in production without a 32+ character `JWT_SECRET`,
rejects local embeddings or the memory store on Vercel, logs one JSON line per request with a request id,
and the local server shuts down gracefully on SIGTERM.

## Evaluation

`backend/eval/golden.jsonl` has 25 questions over the sample data: 20 answerable (with the expected
document) and 5 deliberately unanswerable (e.g. *"Who has worked at NASA?"*).

```bash
npm run eval -- --retrieval-only                 # retrieval metrics, no API key needed
npm run eval -- --retrieval-only --mode vector   # baseline: vector search only
npm run eval                                     # full run: answers, faithfulness, latency, cost
```

**Retrieval results (measured with local MiniLM embeddings, sample data, k=5, threshold 0.30):**

| Setting | hit@1 | recall@5 | MRR | Unanswerable filtered before the LLM |
|---|---|---|---|---|
| Vector search only (baseline) | 0.85 | 0.90 | 0.867 | 0.80 |
| **Hybrid: vector + BM25 with RRF (final)** | **1.00** | **1.00** | **1.000** | 0.60 |

Vector-only search missed *"Who won a national hackathon?"* (similarity 0.107) and *"Which candidate
published a research paper?"* (0.18). MiniLM is weak on exact terms like these. Adding BM25 keyword search
fixed both. The trade-off: two unanswerable questions now share keywords with documents and reach the
LLM, so the grounded prompt's *"Not found"* rule has to catch them. The full run measures that.

**Answer results (run `npm run eval` with your key and fill these in):**

| Metric | Value |
|---|---|
| Correctness (expected name in answer) | _TBD_ |
| Faithfulness (LLM judge: every claim supported) | _TBD_ |
| Citation validity (cited docs were retrieved) | _TBD_ |
| Not-found accuracy on unanswerable questions | _TBD_ |
| Latency p50 / p95 | _TBD_ |
| Avg tokens / cost per question | _TBD_ |

Each run saves a JSON report with per-question details to `backend/eval/results/`.

## Design decisions

- **Chunks of 200 tokens counted with the embedding model's own tokenizer.** MiniLM silently ignores input
  after 256 tokens, so a bigger chunk would be stored but only partly embedded. Chunks are cut on word
  boundaries and sliced from the original text, so casing is preserved for the LLM.
- **Embedding sync with content hashes.** Chunk IDs include a SHA-256 of the text, so re-uploading a resume
  embeds only what changed and deletes stale chunks. That means no duplicates and no wasted embedding work.
- **Hallucination defences in layers:** relevance gate (skip the LLM when nothing is relevant), grounded
  system prompt with mandatory citations and a fixed "Not found" reply, `temperature: 0`, verified
  evidence quotes for scoring, and an LLM-as-judge faithfulness metric.
- **Prompt injection:** documents are wrapped as data and the prompt says to ignore instructions inside them.
  A resume saying "rate me 5" still needs a real quote to earn points.
- **One LLM call per candidate for scoring** (all skills in one JSON response) instead of one per skill.
  That's fewer requests, lower cost, and it stays inside free-tier rate limits.
- **Retries only on transient errors** (429, 5xx, timeouts, network) with exponential backoff and jitter.
  A 400 is never retried because it would fail again.
- **Storage behind one interface** (`src/store.js`, repository pattern): MongoDB in production, in-memory for
  tests and demos. Both implementations refuse any chunk query without an `ownerId`.
- **Auth:** passwords hashed with bcrypt, a generic "Invalid email or password" (no account enumeration),
  JWT verification pinned to HS256 (blocks the `alg: none` trick), the user re-checked on every request,
  and login/register rate-limited against brute force.
- **Keyword gate before AI scoring:** deterministic and free, so the LLM only scores candidates who meet the
  hard requirements. Whole-term matching means "Java" doesn't match "JavaScript", while "Node.js" and "C++" work.
- **Keyword-only retrieval hits need at least 50% of the best keyword score**, so chunks sharing only a
  generic word (like "built") stay out of the context.
- **Layers:** routes (HTTP + validation) → services (`auth`, `ingest`, `retrieval`, `rag`, `scoring`) → store.

## Limitations and next steps

- Small synthetic dataset (all people are fictional).
- Vector search scans all chunks in Node: fine for hundreds, but use Atlas Vector Search for thousands.
- LLM-as-judge is itself imperfect. It should be calibrated against human labels.
- No OCR for scanned PDFs. The JWT is kept in localStorage for simplicity; an httpOnly cookie is safer against XSS.
- Rate limits are in-memory per instance; on Vercel's many instances they would move to Redis.
- The Gemini embedding numbers still need measuring with your key (`npm run eval -- --retrieval-only`).
- Next: a cross-encoder re-ranker, PII redaction before scoring, streaming answers, refresh tokens,
  and a job queue for large `/rank` runs.
