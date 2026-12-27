// Index every sample PDF (resume_*.pdf -> resume, jd_*.pdf -> jd) and register it.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeDocId, upsertPdf } from "./ingest.js";
import { getStore } from "./store.js";

export const SAMPLES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "samples");

export async function seedSamples({ ownerId, store = getStore(), maxTokens, overlap, quiet = false } = {}) {
  const results = [];
  const files = (await fs.readdir(SAMPLES_DIR)).filter((f) => f.endsWith(".pdf")).sort();
  for (const file of files) {
    const kind = file.startsWith("jd_") ? "jd" : "resume";
    const docId = makeDocId(file);
    const r = await upsertPdf(await fs.readFile(path.join(SAMPLES_DIR, file)), { ownerId, docId, kind, store, maxTokens, overlap });
    await store.upsertDocument({ ownerId, docId, kind, filename: file, chunks: r.chunks });
    results.push(r);
    if (!quiet) console.log(`${docId.padEnd(26)} ${kind.padEnd(6)} chunks=${r.chunks} added=${r.added} deleted=${r.deleted} unchanged=${r.unchanged}`);
  }
  return results;
}
