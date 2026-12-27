// Evaluate HireLens on a golden question set.
//
// Retrieval metrics (no API key needed): hit@1, recall@k, MRR, unanswerable questions filtered out.
// Answer metrics (needs the LLM):        correctness, faithfulness (LLM judge), citation validity,
//                                        not-found accuracy, latency p50/p95, tokens and cost.
//
//   node eval/eval.js --retrieval-only
//   node eval/eval.js --retrieval-only --mode vector     (baseline)
//   node eval/eval.js                                    (full run with your LLM)
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { config } from "../src/config.js";
import { chat } from "../src/llm.js";
import { answer, NOT_FOUND } from "../src/rag.js";
import { buildContext, retrieve } from "../src/retrieval.js";
import { seedSamples } from "../src/seed.js";
import { createMemoryStore } from "../src/stores/memoryStore.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({ options: {
  k: { type: "string", default: String(config.topK) },
  "min-score": { type: "string", default: String(config.minScore) },
  "chunk-tokens": { type: "string", default: String(config.chunkTokens) },
  overlap: { type: "string", default: String(config.chunkOverlap) },
  mode: { type: "string", default: config.retrievalMode },
  "retrieval-only": { type: "boolean", default: false },
  label: { type: "string", default: "" },
  sweep: { type: "boolean", default: false },
} });

// --sweep: try several similarity thresholds (retrieval only) to pick MIN_SCORE for a new embedding model.
if (args.sweep) {
  const { execFileSync } = await import("node:child_process");
  console.log("min_score  hit@1  recall  mrr    unanswerable_filtered");
  for (const t of [0.2, 0.3, 0.4, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8]) {
    const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--retrieval-only", "--min-score", String(t),
      "--mode", args.mode, "--label", "sweep"], { encoding: "utf8" });
    const r = JSON.parse(out.slice(0, out.indexOf("\nFull report"))).retrieval;
    const rec = Object.entries(r).find(([key]) => key.startsWith("recall@"))[1];
    console.log(`${String(t).padEnd(10)} ${String(r["hit@1"]).padEnd(6)} ${String(rec).padEnd(7)} ${String(r.mrr).padEnd(6)} ${r.unanswerable_filtered}`);
  }
  for (const f of fs.readdirSync(path.join(HERE, "results")).filter((f) => f.endsWith("-sweep.json"))) {
    fs.unlinkSync(path.join(HERE, "results", f));
  }
  console.log("\nRun with --mode vector, pick the highest threshold before recall starts to drop, set MIN_SCORE, keep RETRIEVAL_MODE=hybrid.");
  process.exit(0);
}
const k = Number(args.k), minScore = Number(args["min-score"]);

const JUDGE = (context, ans) => `You are checking an AI answer for hallucinations.
Context:
${context}

Answer:
${ans}

Is EVERY factual claim in the answer supported by the context? Reply with one word: YES or NO.`;

const mean = (xs) => (xs.length ? Number((xs.reduce((a, b) => a + Number(b), 0) / xs.length).toFixed(3)) : null);
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))] : 0; };

// A fresh in-memory index per run, so different chunk settings can be compared.
const store = createMemoryStore();
const OWNER = "eval";
await seedSamples({ ownerId: OWNER, store, maxTokens: Number(args["chunk-tokens"]), overlap: Number(args.overlap), quiet: true });

const rows = fs.readFileSync(path.join(HERE, "golden.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse);
const m = { hit1: [], recall: [], rr: [], filtered: [], correct: [], faithful: [], citeOk: [], notFoundOk: [], lat: [], tokens: [], cost: [] };
const perQuestion = [];

for (const r of rows) {
  const kind = "kind" in r ? r.kind : "resume";
  const filter = kind ? { kind } : {};
  const hits = await retrieve(r.q, { ownerId: OWNER, k, minScore, filter, mode: args.mode, store });
  const ranked = [...new Set(hits.map((h) => h.docId))];
  const expected = new Set(r.doc_ids);
  const item = { q: r.q, retrieved: ranked };

  if (expected.size) {
    const idx = ranked.findIndex((d) => expected.has(d));
    m.hit1.push(idx === 0); m.recall.push(idx >= 0); m.rr.push(idx >= 0 ? 1 / (idx + 1) : 0);
  } else {
    m.filtered.push(hits.length === 0); // ideal: nothing passes the relevance gate
  }

  if (!args["retrieval-only"]) {
    const out = await answer(r.q, { ownerId: OWNER, kind, k, minScore, mode: args.mode, log: false, store });
    m.lat.push(out.latency_ms); m.tokens.push(out.tokens); m.cost.push(out.cost_usd);
    item.answer = out.answer;
    if (expected.size) {
      const text = out.answer.toLowerCase();
      m.correct.push((r.must_contain ?? []).every((s) => text.includes(s.toLowerCase())));
      const cited = new Set([...out.answer.matchAll(/\[([a-z0-9_]+) p\.\d+\]/g)].map((x) => x[1]));
      const retrieved = new Set(hits.map((h) => h.docId));
      m.citeOk.push(cited.size > 0 && [...cited].every((d) => retrieved.has(d)));
      if (out.answered) {
        const v = await chat({ messages: [{ role: "user", content: JUDGE(buildContext(hits), out.answer) }], maxTokens: 5 });
        m.faithful.push(v.text.trim().toUpperCase().startsWith("YES"));
      }
    } else {
      m.notFoundOk.push(out.answer.startsWith(NOT_FOUND));
    }
    await new Promise((res) => setTimeout(res, 500)); // stay polite with free-tier rate limits
  }
  perQuestion.push(item);
}

const report = {
  label: args.label,
  settings: { k, min_score: minScore, chunk_tokens: Number(args["chunk-tokens"]), overlap: Number(args.overlap),
    mode: args.mode, model: args["retrieval-only"] ? null : config.llmModel },
  retrieval: { questions: m.recall.length, "hit@1": mean(m.hit1), [`recall@${k}`]: mean(m.recall),
    mrr: mean(m.rr), unanswerable_filtered: mean(m.filtered) },
};
if (!args["retrieval-only"]) {
  report.answers = { correctness: mean(m.correct), faithfulness: mean(m.faithful), citation_validity: mean(m.citeOk),
    not_found_accuracy: mean(m.notFoundOk), latency_p50_ms: pct(m.lat, 0.5), latency_p95_ms: pct(m.lat, 0.95),
    avg_tokens: mean(m.tokens), avg_cost_usd: m.cost.length ? Number((m.cost.reduce((a, b) => a + b, 0) / m.cost.length).toFixed(6)) : null };
}
report.per_question = perQuestion;

const outDir = path.join(HERE, "results");
fs.mkdirSync(outDir, { recursive: true });
const name = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}${args.label ? "-" + args.label : ""}.json`;
fs.writeFileSync(path.join(outDir, name), JSON.stringify(report, null, 2));
const { per_question, ...summary } = report;
console.log(JSON.stringify(summary, null, 2));
console.log(`\nFull report: eval/results/${name}`);
