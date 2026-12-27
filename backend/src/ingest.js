// PDF -> text -> token-limited chunks -> embeddings, re-embedding only chunks whose text changed.
import { createHash } from "node:crypto";
// import { PDFParse } from "pdf-parse";

import { DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";

globalThis.DOMMatrix ??= DOMMatrix;
globalThis.ImageData ??= ImageData;
globalThis.Path2D ??= Path2D;

const { PDFParse } = await import("pdf-parse");
import { config } from "./config.js";
import { countTokens, embed, embeddingSpace } from "./embeddings.js";
import { getStore } from "./store.js";

export function clean(text) {
  return text.replace(/\u0000/g, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

export function makeDocId(filename) {
  const stem = filename.replace(/\.[^.]+$/, "").toLowerCase();
  return stem.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "doc";
}

export async function readPdf(buffer) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return result.pages
      .map((p, i) => ({ page: p.num ?? i + 1, text: clean(p.text ?? "") }))
      .filter((p) => p.text);
  } finally {
    await parser.destroy();
  }
}

/**
 * Split text into chunks of at most maxTokens tokens, where consecutive chunks share ~overlap tokens.
 * Tokens are counted with the embedding model's own tokenizer, because MiniLM silently ignores
 * everything after 256 tokens. Chunks are cut on word boundaries and sliced from the original text,
 * so casing and line breaks are preserved for the LLM.
 */
export async function chunkText(text, maxTokens = config.chunkTokens, overlap = config.chunkOverlap) {
  if (overlap >= maxTokens) throw new Error("overlap must be smaller than maxTokens");
  const words = [...text.matchAll(/\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, word: m[0] }));
  for (const w of words) w.tokens = Math.max(1, await countTokens(w.word));

  const chunks = [];
  let i = 0;
  while (i < words.length) {
    let j = i, used = 0;
    while (j < words.length && (used + words[j].tokens <= maxTokens || j === i)) used += words[j++].tokens;
    chunks.push(text.slice(words[i].start, words[j - 1].end));
    if (j >= words.length) break;
    // Step back so the next chunk starts with the last ~overlap tokens of this one.
    let k = j, back = 0;
    while (k - 1 > i && back + words[k - 1].tokens <= overlap) back += words[--k].tokens;
    i = k;
  }
  return chunks;
}

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Index a PDF. Unchanged chunks are skipped, changed ones embedded, stale ones deleted. */
export async function upsertPdf(buffer, { ownerId, docId, kind = "resume", maxTokens, overlap, store = getStore() }) {
  if (!ownerId) throw new Error("ownerId is required");
  const pages = await readPdf(buffer);
  if (!pages.length) throw new Error("No extractable text (scanned PDF?). OCR is not supported yet.");

  const space = embeddingSpace(); // part of the hash: switching embedding models re-embeds everything
  const wanted = [];
  for (const { page, text } of pages) {
    const pieces = await chunkText(text, maxTokens, overlap);
    pieces.forEach((piece, idx) => {
      wanted.push({ chunkId: `${ownerId}:${docId}:${page}:${idx}:${sha(space + piece)}`, ownerId, docId, kind, page,
        text: piece, space });
    });
  }

  const existing = new Set(await store.getChunkIds(ownerId, docId));
  const wantedIds = new Set(wanted.map((c) => c.chunkId));
  const stale = [...existing].filter((id) => !wantedIds.has(id));
  const fresh = wanted.filter((c) => !existing.has(c.chunkId));

  await store.deleteChunks(stale);
  if (fresh.length) {
    const vectors = await embed(fresh.map((c) => c.text)); // only new or changed text is embedded
    await store.insertChunks(fresh.map((c, i) => ({ ...c, embedding: vectors[i] })));
  }
  return { doc_id: docId, kind, chunks: wanted.length, added: fresh.length,
    deleted: stale.length, unchanged: wanted.length - fresh.length };
}

export async function deleteDoc(ownerId, docId, store = getStore()) {
  const ids = await store.getChunkIds(ownerId, docId);
  await store.deleteChunks(ids);
  return ids.length;
}
