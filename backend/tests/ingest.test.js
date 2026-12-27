import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { OWNER } from "./helpers.js";
import { countTokens } from "../src/embeddings.js";
import { chunkText, deleteDoc, makeDocId, upsertPdf } from "../src/ingest.js";
import { SAMPLES_DIR } from "../src/seed.js";
import { createMemoryStore } from "../src/stores/memoryStore.js";

test("chunks respect the token limit and overlap", async () => {
  const text = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" ");
  const chunks = await chunkText(text, 200, 40);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok((await countTokens(c)) <= 200);
  const lastWord = chunks[0].split(" ").at(-1);
  assert.ok(chunks[1].includes(lastWord), "next chunk starts with the overlap");
});

test("chunks keep original casing", async () => {
  assert.deepEqual(await chunkText("FastAPI and PostgreSQL", 200, 40), ["FastAPI and PostgreSQL"]);
});

test("doc ids are safe", () => {
  assert.equal(makeDocId("../My Resume (1).PDF"), "my_resume_1");
});

test("re-ingesting only embeds changed chunks", async () => {
  const store = createMemoryStore();
  const priya = await fs.readFile(path.join(SAMPLES_DIR, "resume_priya_sharma.pdf"));
  const arjun = await fs.readFile(path.join(SAMPLES_DIR, "resume_arjun_mehta.pdf"));

  const first = await upsertPdf(priya, { ownerId: OWNER, docId: "resume_test", store });
  assert.ok(first.chunks > 0);
  assert.equal(first.added, first.chunks);

  const again = await upsertPdf(priya, { ownerId: OWNER, docId: "resume_test", store });
  assert.deepEqual([again.added, again.deleted, again.unchanged], [0, 0, first.chunks]);

  const changed = await upsertPdf(arjun, { ownerId: OWNER, docId: "resume_test", store }); // same id, new content
  assert.equal(changed.deleted, first.chunks);
  assert.equal(changed.added, changed.chunks);
  assert.equal((await store.getChunkIds(OWNER, "resume_test")).length, changed.chunks);

  assert.equal(await deleteDoc(OWNER, "resume_test", store), changed.chunks);
});
