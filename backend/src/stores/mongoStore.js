// MongoDB store (Mongoose). Collections: users, documents, chunks (with embeddings), querylogs.
// Every document, chunk and log carries ownerId, and every query filters on it (multi-tenant isolation).
import mongoose from "mongoose";

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  passwordHash: { type: String, required: true },
}, { timestamps: true });

const documentSchema = new mongoose.Schema({
  ownerId: { type: String, required: true },
  docId: { type: String, required: true },
  kind: { type: String, enum: ["resume", "jd"], required: true },
  filename: { type: String, required: true },
  chunks: { type: Number, required: true },
}, { timestamps: true });
documentSchema.index({ ownerId: 1, docId: 1 }, { unique: true });

const chunkSchema = new mongoose.Schema({
  chunkId: { type: String, required: true, unique: true }, // "<ownerId>:<docId>:<page>:<index>:<sha256 prefix>"
  ownerId: { type: String, required: true },
  docId: { type: String, required: true },
  kind: { type: String, required: true },
  page: { type: Number, required: true },
  text: { type: String, required: true },
  embedding: { type: [Number], required: true }, // unit-length vector from the embedding model
  space: { type: String, required: true }, // which embedding model produced it, e.g. "api:gemini-embedding-001"
});
chunkSchema.index({ ownerId: 1, kind: 1 });
chunkSchema.index({ ownerId: 1, docId: 1 });

const queryLogSchema = new mongoose.Schema({
  ownerId: { type: String, required: true },
  endpoint: { type: String, required: true },
  question: String,
  latencyMs: Number,
  tokens: Number,
  costUsd: Number,
  nSources: Number,
  answered: Boolean,
}, { timestamps: { createdAt: "ts", updatedAt: false } });
queryLogSchema.index({ ownerId: 1, endpoint: 1 });

const User = mongoose.model("User", userSchema);
const DocumentModel = mongoose.model("Document", documentSchema);
const Chunk = mongoose.model("Chunk", chunkSchema);
const QueryLog = mongoose.model("QueryLog", queryLogSchema);

const requireOwner = (ownerId) => {
  if (!ownerId) throw new Error("ownerId is required: every query is scoped to one user");
};
const publicUser = (u) => (u ? { id: String(u._id), email: u.email, name: u.name } : null);

export async function createMongoStore(uri) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  await Promise.all([User.init(), DocumentModel.init(), Chunk.init(), QueryLog.init()]); // build indexes

  return {
    // ---- users ----
    async createUser({ email, name, passwordHash }) {
      try {
        return publicUser(await User.create({ email, name, passwordHash }));
      } catch (err) {
        if (err.code === 11000) throw Object.assign(new Error("Email already registered"), { code: "DUPLICATE_EMAIL" });
        throw err;
      }
    },
    async findUserByEmail(email) {
      const u = await User.findOne({ email }).lean();
      return u ? { ...publicUser(u), passwordHash: u.passwordHash } : null;
    },
    async findUserById(id) {
      if (!mongoose.isValidObjectId(id)) return null;
      return publicUser(await User.findById(id).lean());
    },

    // ---- documents ----
    async upsertDocument({ ownerId, docId, kind, filename, chunks }) {
      requireOwner(ownerId);
      await DocumentModel.updateOne({ ownerId, docId }, { ownerId, docId, kind, filename, chunks }, { upsert: true });
    },
    async listDocuments(ownerId, kind) {
      requireOwner(ownerId);
      return DocumentModel.find({ ownerId, ...(kind && { kind }) }, { _id: 0, __v: 0 }).sort({ kind: 1, docId: 1 }).lean();
    },
    async deleteDocument(ownerId, docId) {
      requireOwner(ownerId);
      await DocumentModel.deleteOne({ ownerId, docId });
    },

    // ---- chunks ----
    async getChunkIds(ownerId, docId) {
      requireOwner(ownerId);
      return (await Chunk.find({ ownerId, docId }, { chunkId: 1 }).lean()).map((c) => c.chunkId);
    },
    async getChunks({ ownerId, docId, kind } = {}) {
      requireOwner(ownerId);
      return Chunk.find({ ownerId, ...(docId && { docId }), ...(kind && { kind }) }, { _id: 0, __v: 0 }).lean();
    },
    async insertChunks(list) {
      list.forEach((c) => requireOwner(c.ownerId));
      if (list.length) await Chunk.insertMany(list, { ordered: false });
    },
    async deleteChunks(ids) {
      if (ids.length) await Chunk.deleteMany({ chunkId: { $in: ids } });
    },

    // ---- query log ----
    async logQuery(entry) {
      await QueryLog.create(entry);
    },
    async stats(ownerId) {
      requireOwner(ownerId);
      // Aggregation pipeline: one pass computes averages, sums and percentiles ($percentile needs MongoDB 7+).
      const [row] = await QueryLog.aggregate([
        { $match: { ownerId, endpoint: "ask" } },
        { $group: {
          _id: null,
          questions: { $sum: 1 },
          avgLatency: { $avg: "$latencyMs" },
          pct: { $percentile: { input: "$latencyMs", p: [0.5, 0.95], method: "approximate" } },
          tokens: { $sum: "$tokens" },
          cost: { $sum: "$costUsd" },
          answered: { $avg: { $cond: ["$answered", 1, 0] } },
        } },
      ]);
      if (!row) return { questions: 0, avg_latency_ms: 0, p50_latency_ms: null, p95_latency_ms: null,
        total_tokens: 0, total_cost_usd: 0, answered_rate: 0 };
      return {
        questions: row.questions,
        avg_latency_ms: Math.round(row.avgLatency),
        p50_latency_ms: Math.round(row.pct[0]),
        p95_latency_ms: Math.round(row.pct[1]),
        total_tokens: row.tokens,
        total_cost_usd: Number(row.cost.toFixed(6)),
        answered_rate: Number(row.answered.toFixed(3)),
      };
    },
    async ping() {
      return mongoose.connection.readyState === 1;
    },
    async close() {
      await mongoose.disconnect();
    },
  };
}
