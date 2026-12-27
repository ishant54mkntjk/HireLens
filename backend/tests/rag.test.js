import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeLLM, OWNER } from "./helpers.js";
import { bm25Scores } from "../src/bm25.js";
import { answer, NOT_FOUND } from "../src/rag.js";
import { retrieve } from "../src/retrieval.js";

test("BM25 ranks the document containing a rare term first", () => {
  const s = bm25Scores("hackathon winner", ["won a hackathon", "built a REST API", "hackathon hackathon winner"]);
  assert.ok(s[2] > s[0] && s[0] > 0 && s[1] === 0);
});

test("hybrid finds an exact keyword that vector search misses", async () => {
  const q = "Who won a national hackathon?";
  const vector = await retrieve(q, { ownerId: OWNER, minScore: 0.3, mode: "vector" });
  const hybrid = await retrieve(q, { ownerId: OWNER, minScore: 0.3, mode: "hybrid" });
  assert.ok(!vector.some((h) => h.docId === "resume_kavya_nair"));
  assert.equal(hybrid[0].docId, "resume_kavya_nair");
  assert.equal(hybrid[0].match, "keyword");
});

test("kind filter only returns JDs", async () => {
  const hits = await retrieve("stipend internship", { ownerId: OWNER, filter: { kind: "jd" } });
  assert.ok(hits.length && hits.every((h) => h.kind === "jd"));
});

test("no relevant context means no LLM call", async () => {
  const calls = fakeLLM("should not be called");
  const out = await answer("Who speaks fluent Japanese?", { ownerId: OWNER, kind: null, log: false });
  assert.equal(out.answer, NOT_FOUND);
  assert.equal(out.tokens, 0);
  assert.equal(calls.length, 0);
});

test("answer sends grounded context and reports tokens", async () => {
  const calls = fakeLLM("Kavya Nair built TripPilot with LangGraph [resume_kavya_nair p.1].");
  const out = await answer("Who built agents with LangGraph?", { ownerId: OWNER, log: false });
  assert.ok(out.answered);
  assert.equal(out.sources[0].doc_id, "resume_kavya_nair");
  assert.equal(out.tokens, 120);
  const [system, user] = calls[0];
  assert.match(system.content, /ONLY the information in the context/);
  assert.match(user.content, /\[resume_kavya_nair p\.1\]/);
});

test("retrieval never crosses users", async () => {
  const hits = await retrieve("Python FastAPI LangGraph", { ownerId: "someone-else", minScore: 0 });
  assert.equal(hits.length, 0);
  await assert.rejects(retrieve("Python", { minScore: 0 }), /ownerId is required/);
});

test("generic shared words don't pull weak keyword-only chunks into the context", async () => {
  const hits = await retrieve("Which candidate has built multi-agent systems with LangGraph?", { ownerId: OWNER });
  assert.equal(hits[0].docId, "resume_kavya_nair");
  assert.ok(!hits.some((h) => h.docId === "resume_arjun_mehta"), "Arjun only shares the word 'built'");
});
