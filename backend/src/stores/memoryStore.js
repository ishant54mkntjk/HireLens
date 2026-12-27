// In-memory store with the same interface as the MongoDB store (see src/store.js).
// Used by tests, and for a quick demo with STORE=memory (data is lost on restart).
import { randomUUID } from "node:crypto";

const percentile = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.round(p * (sorted.length - 1)))] : null;

const requireOwner = (ownerId) => {
  if (!ownerId) throw new Error("ownerId is required: every query is scoped to one user");
};

export function createMemoryStore() {
  const users = new Map(); // id -> user
  const documents = new Map(); // `${ownerId}:${docId}` -> document
  const chunks = new Map(); // chunkId -> chunk
  const logs = [];
  const docKey = (ownerId, docId) => `${ownerId}:${docId}`;

  return {
    // ---- users ----
    async createUser({ email, name, passwordHash }) {
      if ([...users.values()].some((u) => u.email === email)) {
        throw Object.assign(new Error("Email already registered"), { code: "DUPLICATE_EMAIL" });
      }
      const user = { id: randomUUID(), email, name, passwordHash, createdAt: new Date() };
      users.set(user.id, user);
      return { id: user.id, email, name };
    },
    async findUserByEmail(email) {
      return [...users.values()].find((u) => u.email === email) ?? null;
    },
    async findUserById(id) {
      const u = users.get(id);
      return u ? { id: u.id, email: u.email, name: u.name } : null;
    },

    // ---- documents ----
    async upsertDocument(doc) {
      requireOwner(doc.ownerId);
      documents.set(docKey(doc.ownerId, doc.docId), { ...doc, updatedAt: new Date() });
    },
    async listDocuments(ownerId, kind) {
      requireOwner(ownerId);
      return [...documents.values()].filter((d) => d.ownerId === ownerId && (!kind || d.kind === kind))
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.docId.localeCompare(b.docId));
    },
    async deleteDocument(ownerId, docId) {
      requireOwner(ownerId);
      documents.delete(docKey(ownerId, docId));
    },

    // ---- chunks ----
    async getChunkIds(ownerId, docId) {
      requireOwner(ownerId);
      return [...chunks.values()].filter((c) => c.ownerId === ownerId && c.docId === docId).map((c) => c.chunkId);
    },
    async getChunks({ ownerId, docId, kind } = {}) {
      requireOwner(ownerId);
      return [...chunks.values()].filter((c) => c.ownerId === ownerId
        && (!docId || c.docId === docId) && (!kind || c.kind === kind));
    },
    async insertChunks(list) {
      for (const c of list) {
        requireOwner(c.ownerId);
        chunks.set(c.chunkId, c);
      }
    },
    async deleteChunks(ids) {
      for (const id of ids) chunks.delete(id);
    },

    // ---- query log ----
    async logQuery(entry) {
      logs.push({ ...entry, ts: new Date() });
    },
    async stats(ownerId) {
      requireOwner(ownerId);
      const ask = logs.filter((l) => l.endpoint === "ask" && l.ownerId === ownerId);
      const lat = ask.map((l) => l.latencyMs).sort((a, b) => a - b);
      const sum = (k) => ask.reduce((s, l) => s + l[k], 0);
      return {
        questions: ask.length,
        avg_latency_ms: ask.length ? Math.round(sum("latencyMs") / ask.length) : 0,
        p50_latency_ms: percentile(lat, 0.5),
        p95_latency_ms: percentile(lat, 0.95),
        total_tokens: sum("tokens"),
        total_cost_usd: Number(sum("costUsd").toFixed(6)),
        answered_rate: ask.length ? Number((ask.filter((l) => l.answered).length / ask.length).toFixed(3)) : 0,
      };
    },
    async ping() {
      return true;
    },
    async close() {},
  };
}
