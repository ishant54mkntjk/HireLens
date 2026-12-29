# CLAUDE.md — HireLens

Source of truth: GitHub `ishant54mkntjk/HireLens`, branch `main`.
Last synchronized: commit `66df85f` (28 Dec 2026), kept as branch `baseline/v1.0.0` (first working deployment). Original generated baseline: `37ad08f`.
Every later change is listed in CHANGELOG.md and tagged in code as `[HL-FIX-xx]` / `[HL-SEC-xx]`.
Before any change: `git pull`, confirm HEAD, read the files you will touch. Never paste code
from the original generated zip (`hirelens-mern.zip`) over the repository; it predates every fix below.

## What it is
RAG resume-screening web app. A recruiter uploads resume/JD PDFs, asks questions and gets cited
answers (`[doc_id p.N]`), and ranks candidates against a weighted rubric with verified evidence.

## Layout
```
backend/   Express 5 API, ESM, Node >= 20 (Vercel project #1, root = backend)
  api/index.js        Vercel entry: exports createApp() (no listen, no DNS override)
  src/server.js       Local entry: listen(), graceful shutdown, Google DNS override (see Known issues)
  src/app.js          Routes + middleware (helmet, cors, json 100kb, lazy ensureStore, request-id logs, rate limits)
  src/config.js       All env settings + validateConfig() (fails fast; Vercel requires STORE=mongo, EMBEDDING_PROVIDER=api)
  src/ingest.js       PDF -> pages -> 200-token chunks (40 overlap) -> embeddings; SHA-256 chunk ids skip unchanged text
  src/embeddings.js   api (Gemini OpenAI-compatible) | local (MiniLM via optional @huggingface/transformers)
  src/bm25.js, retrieval.js  Hybrid search: cosine + BM25 fused with RRF (k=60); relevance gate MIN_SCORE / keyword >= 50% of best
  src/rag.js          Grounded prompt, temp 0, NOT_FOUND without an LLM call when nothing passes the gate
  src/scoring.js      Must-have keyword gate -> one JSON call per candidate (zod) -> evidence quote must exist in resume
  src/llm.js          OpenAI SDK -> Groq; withRetry (backoff + jitter on 429/5xx/connection); setChatImpl for tests
  src/auth.js         JWT HS256 (pinned) + bcryptjs; every store query is ownerId-scoped
  src/stores/         mongoStore (Mongoose) | memoryStore (tests/dev)
  eval/               golden.jsonl (25 q: 20 answerable, 5 not), eval.js (--retrieval-only, --mode, --sweep)
  tests/              35 tests, node:test + supertest
frontend/  React 19 + Vite + TypeScript SPA (Vercel project #2, root = frontend)
  src/api.ts          fetch wrapper; VITE_API_URL with trailing slashes stripped; 60 s timeout; 401 -> logout
  src/App.tsx         Auth screen; tabs Documents / Ask / Shortlist / Stats; answers rendered with react-markdown + remark-gfm
  src/index.css       includes .markdown-answer styles
```

## PDF pipeline (current, after fixes)
`pdf-parse@2.4.5` (bundles pdfjs-dist 5.4). In Node it needs canvas primitives:
- `@napi-rs/canvas` is a direct dependency; `DOMMatrix`, `ImageData`, `Path2D` are copied onto `globalThis`.
- `PDFParse.setWorker(getData())` and `new PDFParse({ data, CanvasFactory })` come from `pdf-parse/worker`
  (the library's documented serverless setup).
- `@napi-rs/canvas` (pinned 0.1.80, the version pdf-parse requires) loads a platform binary
  (`@napi-rs/canvas-linux-x64-gnu` on Vercel), which npm treats as an OPTIONAL dependency. Never install with
  `--omit=optional`: it breaks PDF upload.

## Environment
Backend (`backend/.env`, Vercel env): `STORE=mongo`, `MONGODB_URI`, `JWT_SECRET` (>= 32 chars), `CORS_ORIGINS`
(comma list; trailing slash is stripped), `LLM_API_KEY`, `LLM_BASE_URL` (Groq), `LLM_MODEL`, `EMBEDDING_PROVIDER=api`,
`EMBEDDING_API_KEY`, `EMBEDDING_BASE_URL`, `EMBEDDING_MODEL=gemini-embedding-001`, `MIN_SCORE`, `RETRIEVAL_MODE=hybrid`,
`SEED_ON_START`, `DEMO_EMAIL`, `DEMO_PASSWORD`. Frontend: `VITE_API_URL` (build-time; redeploy after changing it).
Live: frontend https://hirelens-eight-iota.vercel.app , API https://hirelens-api-murex.vercel.app

## Commands
```
cd backend && npm ci && npm test        # tests: see "Testing" before trusting a red result
cd backend && npm run dev               # local API on :8000
cd backend && npm run eval -- --sweep --mode vector   # tune MIN_SCORE for the active embedding model
cd frontend && npm ci && npm run build  # tsc -b && vite build
```

## Testing
- Tests are designed for STORE=memory + local MiniLM embeddings + a fake LLM (helpers.js).
- `config.js` loads `backend/.env` via dotenv and helpers.js does NOT pin `EMBEDDING_PROVIDER`, so a developer
  `.env` with `EMBEDDING_PROVIDER=api` silently switches tests to Gemini. Thresholds in rag.test.js were calibrated
  for MiniLM, which is the most likely cause of the two failing RAG tests seen locally (unverified: needs your .env).
- Local MiniLM needs `@huggingface/transformers` (optional dep, so `npm ci` without `--omit=optional`) and either
  Hugging Face access or `LOCAL_MODEL_PATH`.
- Verified 29 Dec 2026 on Node 22, commit 66df85f, full install + local model: 32/32 pass; frontend build passes.
- Deploy-equivalent check: `rm -rf node_modules && npm ci --omit=dev`, then parse a sample PDF and import api/index.js.

## Resolved bugs (do not reintroduce)
| Commit | Fix |
|---|---|
| d9ea7d1 | Root `.gitignore` (.env, node_modules, dist, .vercel). Original only ignored inside frontend/. |
| 37d9683 | package-lock regenerated so `@huggingface/transformers` is optional (original lock was stale). |
| 37d9683 | `CORS_ORIGINS` trimmed and trailing `/` removed (browser Origin never has one). |
| 37d9683 | `dns.setServers(["8.8.8.8","8.8.4.4"])` in server.js for `mongodb+srv` SRV lookup failures on the dev machine. |
| 24c3c59, 326fd10 | PDF.js in Node: `@napi-rs/canvas` globals + `pdf-parse/worker` CanvasFactory and worker data. |
| c8b5a08 | `VITE_API_URL` trailing slashes stripped (prevented `//ask` URLs). |
| 66df85f | LLM answers rendered as Markdown (react-markdown + remark-gfm, no raw HTML) with styles. |

## Deployment constraints
- Vercel function bundle <= 250 MB; `onnxruntime-node` alone is 548 MB, so the local embedding model can never ship.
- Request body <= 4.5 MB (upload cap 4 MB). Function maxDuration 60 s, memory 1024 MB (backend/vercel.json).
- Serverless: no background work, connect to Mongo lazily (`ensureStore`), memory store is useless there.
- `VITE_*` variables are baked in at build time.

## Known issues / limitations (open)
1. (Fixed in HL-FIX-01) `installCommand` was `npm install --omit=optional`, which drops the
   `@napi-rs/canvas` native binary. Now `npm ci --omit=dev`; transformers is a devDependency. Remove any Install
   Command override in the Vercel dashboard so vercel.json is used.
2. (Fixed in HL-FIX-02) `@napi-rs/canvas` pinned to 0.1.80 and deduped to one copy.
3. ingest.js sets the canvas globals AFTER the static `import { PDFParse }` (ESM hoisting); works today, order-fragile.
4. `dns.setServers` overrides system DNS for every local run; should be opt-in via an env var.
5. Tests are not hermetic (dotenv), see Testing.
6. `MIN_SCORE` not yet tuned for Gemini embeddings (0.30 was tuned for MiniLM).
7. Leftovers from the Python version: api.ts comment says "FastAPI"; default rubric mentions Python/FastAPI.
8. Single role (recruiter). No OCR for scanned PDFs.

## Change and rollback rules
- Work on a branch, open a PR, never push to main. Vercel builds a preview for each PR: check it before merging.
- Tag each change in code with the next `[HL-FIX-xx]` / `[HL-SEC-xx]` / `[HL-FEAT-xx]` and add a CHANGELOG.md row.
- Roll back with GitHub's Revert button on the PR (or `git revert`). branch `baseline/v1.0.0` = first working deployment.

## Rules for future changes
- Inspect latest `main` + HEAD hash first; read every file you will touch; targeted, backward-compatible diffs.
- Preserve every fix in "Resolved bugs". Add a test for any bug you fix.
- Any new dependency: check native/optional sub-dependencies, install size, Node/Vercel compatibility.
- Verify with the deploy-equivalent install (`npm ci` exactly as Vercel runs it) and exercise PDF upload, not just import.
- Run backend tests + frontend build; report anything not verified (real Gemini/Groq/Atlas/Vercel) explicitly.
