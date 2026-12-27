
import { createHash } from "node:crypto";
import { getData, CanvasFactory } from "pdf-parse/worker";
import { DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";
import { PDFParse } from "pdf-parse";
import { config } from "./config.js";
import { countTokens, embed, embeddingSpace } from "./embeddings.js";
import { getStore } from "./store.js";

// Canvas compatibility for PDF.js
globalThis.DOMMatrix ??= DOMMatrix;
globalThis.ImageData ??= ImageData;
globalThis.Path2D ??= Path2D;

// Explicit PDF worker configuration
PDFParse.setWorker(getData());

// Clean extracted PDF text
export function clean(text) {
  return text
    .replace(/\u0000/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Generate a safe document ID
export function makeDocId(filename) {
  const stem = filename.replace(/\.[^.]+$/, "").toLowerCase();
  return stem.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "doc";
}

// Extract text page by page from PDF
export async function readPdf(buffer) {
  const parser = new PDFParse({
    data: new Uint8Array(buffer),
    CanvasFactory
  });

  try {
    const result = await parser.getText();

    return result.pages
      .map((page, index) => ({
        page: page.num ?? index + 1,
        text: clean(page.text ?? "")
      }))
      .filter((page) => page.text);
  } finally {
    await parser.destroy();
  }
}

// Split text into token-limited chunks with overlap
export async function chunkText(
  text,
  maxTokens = config.chunkTokens,
  overlap = config.chunkOverlap
) {
  if (overlap >= maxTokens) {
    throw new Error("overlap must be smaller than maxTokens");
  }

  const words = [...text.matchAll(/\S+/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    word: match[0]
  }));

  for (const word of words) {
    word.tokens = Math.max(1, await countTokens(word.word));
  }

  const chunks = [];
  let i = 0;

  while (i < words.length) {
    let j = i;
    let used = 0;

    while (
      j < words.length &&
      (used + words[j].tokens <= maxTokens || j === i)
    ) {
      used += words[j++].tokens;
    }

    chunks.push(text.slice(words[i].start, words[j - 1].end));

    if (j >= words.length) break;

    let k = j;
    let back = 0;

    while (
      k - 1 > i &&
      back + words[k - 1].tokens <= overlap
    ) {
      back += words[--k].tokens;
    }

    i = k;
  }

  return chunks;
}

// Generate SHA-256 hash for change detection
const sha = (text) =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

// Extract, chunk and index a PDF
export async function upsertPdf(
  buffer,
  {
    ownerId,
    docId,
    kind = "resume",
    maxTokens,
    overlap,
    store = getStore()
  }
) {
  if (!ownerId) {
    throw new Error("ownerId is required");
  }

  const pages = await readPdf(buffer);

  if (!pages.length) {
    throw new Error(
      "No extractable text (scanned PDF?). OCR is not supported yet."
    );
  }

  const space = embeddingSpace();
  const wanted = [];

  for (const { page, text } of pages) {
    const pieces = await chunkText(text, maxTokens, overlap);

    pieces.forEach((piece, index) => {
      wanted.push({
        chunkId: `${ownerId}:${docId}:${page}:${index}:${sha(space + piece)}`,
        ownerId,
        docId,
        kind,
        page,
        text: piece,
        space
      });
    });
  }

  const existing = new Set(
    await store.getChunkIds(ownerId, docId)
  );

  const wantedIds = new Set(wanted.map((chunk) => chunk.chunkId));

  const stale = [...existing].filter((id) => !wantedIds.has(id));

  const fresh = wanted.filter(
    (chunk) => !existing.has(chunk.chunkId)
  );

  await store.deleteChunks(stale);

  if (fresh.length) {
    const vectors = await embed(
      fresh.map((chunk) => chunk.text)
    );

    await store.insertChunks(
      fresh.map((chunk, index) => ({
        ...chunk,
        embedding: vectors[index]
      }))
    );
  }

  return {
    doc_id: docId,
    kind,
    chunks: wanted.length,
    added: fresh.length,
    deleted: stale.length,
    unchanged: wanted.length - fresh.length
  };
}

// Delete a document and its indexed chunks
export async function deleteDoc(
  ownerId,
  docId,
  store = getStore()
) {
  const ids = await store.getChunkIds(ownerId, docId);

  await store.deleteChunks(ids);

  return ids.length;
}
