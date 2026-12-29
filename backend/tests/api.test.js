import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import request from "supertest";
import { auth, fakeLLM } from "./helpers.js";
import { createApp } from "../src/app.js";
import { evidenceIsReal, keywordScreen, mapLimit, normalizeRubric } from "../src/scoring.js";
import { SAMPLES_DIR } from "../src/seed.js";

const app = createApp();

// ---------- auth ----------
test("health is public", async () => {
  const r = await request(app).get("/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.db, true);
});

test("protected routes reject missing, malformed and forged tokens", async () => {
  assert.equal((await request(app).get("/documents")).status, 401);
  assert.equal((await request(app).get("/documents").set("Authorization", "Bearer nope")).status, 401);
  const forged = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0."; // alg "none" attack
  assert.equal((await request(app).get("/documents").set("Authorization", `Bearer ${forged}`)).status, 401);
});

test("register, login, me; duplicate email and wrong password are rejected", async () => {
  const reg = await request(app).post("/auth/register").send({ name: "Asha", email: "Asha@Example.com", password: "supersecret1" });
  assert.equal(reg.status, 201);
  assert.ok(reg.body.token);
  assert.equal(reg.body.user.email, "asha@example.com");
  assert.equal(reg.body.user.passwordHash, undefined, "never return the hash");

  assert.equal((await request(app).post("/auth/register").send({ name: "Asha", email: "asha@example.com", password: "supersecret1" })).status, 409);
  assert.equal((await request(app).post("/auth/register").send({ name: "A", email: "bad", password: "short" })).status, 422);

  const bad = await request(app).post("/auth/login").send({ email: "asha@example.com", password: "wrong-password" });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.detail, "Invalid email or password");

  const ok = await request(app).post("/auth/login").send({ email: "asha@example.com", password: "supersecret1" });
  assert.equal(ok.status, 200);
  const me = await request(app).get("/auth/me").set("Authorization", `Bearer ${ok.body.token}`);
  assert.equal(me.body.user.name, "Asha");
});

test("users only see their own documents", async () => {
  const other = await request(app).post("/auth/register").send({ name: "Other", email: "other@example.com", password: "supersecret1" });
  const docs = await request(app).get("/documents").set("Authorization", `Bearer ${other.body.token}`);
  assert.deepEqual(docs.body, []);
  fakeLLM("should not be called");
  const ask = await request(app).post("/ask").set("Authorization", `Bearer ${other.body.token}`).send({ question: "Who knows LangGraph?" });
  assert.equal(ask.body.answered, false);
  assert.equal(ask.body.sources.length, 0);
});

// ---------- documents ----------
test("lists the 8 sample resumes", async () => {
  const r = await auth(request(app).get("/documents").query({ kind: "resume" }));
  assert.equal(r.body.length, 8);
});

test("rejects non-PDF uploads, by extension and by content", async () => {
  assert.equal((await auth(request(app).post("/ingest")).attach("file", Buffer.from("hello"), "notes.txt")).status, 400);
  assert.equal((await auth(request(app).post("/ingest")).attach("file", Buffer.from("not a pdf"), "fake.pdf")).status, 400);
});

// [HL-SEC-03] A broken PDF gets a safe message, never the raw parser error.
test("a corrupt PDF returns a safe 422 without internal error details", async () => {
  const r = await auth(request(app).post("/ingest")).attach("file", Buffer.from("%PDF-1.7 garbage"), "broken.pdf");
  assert.equal(r.status, 422);
  assert.equal(r.body.detail, "Could not read this PDF");
  assert.ok(r.body.request_id);
});

// [HL-SEC-02] Unknown email and wrong password give the same 401.
test("login gives the same answer for an unknown email and a wrong password", async () => {
  const unknown = await request(app).post("/auth/login").send({ email: "nobody@example.com", password: "whatever1" });
  const wrong = await request(app).post("/auth/login").send({ email: "test@example.com", password: "wrongpass1" });
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(unknown.body, wrong.body);
});

test("upload a PDF, re-upload is a no-op, delete removes it", async () => {
  const pdf = await fs.readFile(path.join(SAMPLES_DIR, "resume_meera_iyer.pdf"));
  const first = await auth(request(app).post("/ingest")).field("kind", "resume").attach("file", pdf, "New Candidate.pdf");
  assert.equal(first.status, 200);
  assert.equal(first.body.doc_id, "new_candidate");
  const again = await auth(request(app).post("/ingest")).field("kind", "resume").attach("file", pdf, "New Candidate.pdf");
  assert.equal(again.body.added, 0);
  const del = await auth(request(app).delete("/documents/new_candidate"));
  assert.equal(del.status, 200);
  assert.equal((await auth(request(app).delete("/documents/new_candidate"))).status, 404);
});

// ---------- scoring & shortlisting ----------
test("evidence check ignores case and punctuation", () => {
  const ctx = "Built a RAG pipeline with LangChain, ChromaDB and FastAPI.";
  assert.ok(evidenceIsReal("built a rag pipeline with langchain chromadb", ctx));
  assert.ok(!evidenceIsReal("Built a RAG pipeline with Pinecone", ctx));
  assert.ok(!evidenceIsReal("", ctx));
});

test("rubric weights are normalised", () => {
  assert.deepEqual(normalizeRubric({ Python: 3, SQL: 1 }), { Python: 0.75, SQL: 0.25 });
  assert.throws(() => normalizeRubric({ Python: 0 }), RangeError);
});

test("keyword screen matches whole terms only", () => {
  const r = keywordScreen("Skills: JavaScript, Node.js, C++, RAG", ["Java", "node.js", "C++", "rag", "FastAPI"]);
  assert.deepEqual(r, { matched: ["node.js", "C++", "rag"], missing: ["Java", "FastAPI"] });
});

test("mapLimit never runs more than the limit at once", async () => {
  let running = 0, peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (x) => {
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
  assert.equal(peak, 2);
});

test("hallucinated evidence scores zero", async () => {
  fakeLLM(JSON.stringify({ skills: [
    { skill: "Python", score: 5, evidence: "Python, FastAPI, LangChain", reason: "listed" },
    { skill: "SQL", score: 5, evidence: "Led a 50-person SQL team at Google", reason: "made up" },
  ] }));
  const r = await auth(request(app).post("/score")).send({ doc_id: "resume_priya_sharma", rubric: { Python: 1, SQL: 1 } });
  assert.equal(r.status, 200);
  const skills = Object.fromEntries(r.body.skills.map((s) => [s.skill, s]));
  assert.ok(skills.Python.verified);
  assert.equal(skills.Python.score, 5);
  assert.ok(!skills.SQL.verified);
  assert.equal(skills.SQL.score, 0);
  assert.equal(r.body.weighted_score, 50);
});

test("malformed LLM JSON does not crash", async () => {
  fakeLLM("this is not json");
  const r = await auth(request(app).post("/score")).send({ doc_id: "resume_kavya_nair" });
  assert.equal(r.status, 200);
  assert.equal(r.body.weighted_score, 0);
});

test("unknown candidate returns 404", async () => {
  fakeLLM("{}");
  assert.equal((await auth(request(app).post("/score")).send({ doc_id: "nobody" })).status, 404);
});

test("rank: must-have keywords exclude candidates before any LLM call", async () => {
  const calls = fakeLLM((messages) => {
    const ctx = messages[0].content.split("Resume excerpts:\n")[1];
    return JSON.stringify({ skills: [{ skill: "Python", score: 4, evidence: ctx.split(/\s+/).slice(0, 4).join(" "), reason: "ok" }] });
  });
  const r = await auth(request(app).post("/rank")).send({ rubric: { Python: 1 }, must_have: ["FastAPI", "Python"] });
  assert.equal(r.status, 200);
  const ranked = r.body.ranking.map((x) => x.doc_id).sort();
  assert.deepEqual(ranked, ["resume_kavya_nair", "resume_priya_sharma"]); // the only two with both terms
  assert.equal(r.body.excluded.length, 6);
  assert.ok(r.body.excluded.find((e) => e.doc_id === "resume_arjun_mehta").keywords_missing.includes("Python"));
  assert.equal(calls.length, 2, "LLM called only for candidates who passed the keyword gate");
});

// ---------- validation, rate limit, stats ----------
test("validates the question and malformed JSON", async () => {
  assert.equal((await auth(request(app).post("/ask")).send({ question: "hi" })).status, 422);
  const bad = await auth(request(app).post("/ask")).set("Content-Type", "application/json").send("{oops");
  assert.equal(bad.status, 400);
});

test("rate limit returns 429 and queries are logged per user", async () => {
  fakeLLM("Arjun Mehta [resume_arjun_mehta p.1].");
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await auth(request(app).post("/ask")).send({ question: "Who knows MongoDB?" })).status);
  // Limit is 3/min per user; the 422 above counted (the malformed-JSON 400 is rejected before the limiter).
  assert.deepEqual(codes, [200, 200, 429, 429]);
  const stats = await auth(request(app).get("/stats"));
  assert.equal(stats.body.questions, 2);
});
