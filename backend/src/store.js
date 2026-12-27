// The app talks to storage only through this module (repository pattern), so MongoDB can be
// swapped for the in-memory store in tests and demos without touching business logic.
//
// Store interface (both implementations):
//   users:     createUser({email,name,passwordHash}), findUserByEmail(email), findUserById(id)
//   documents: upsertDocument({ownerId,docId,kind,filename,chunks}), listDocuments(ownerId,kind), deleteDocument(ownerId,docId)
//   chunks:    getChunkIds(ownerId,docId), getChunks({ownerId,docId?,kind?}), insertChunks(list), deleteChunks(ids)
//   logs:      logQuery(entry), stats(ownerId)
//   infra:     ping(), close()
import { config } from "./config.js";
import { createMemoryStore } from "./stores/memoryStore.js";

let store = null;
let initPromise = null;

/** Connect once and reuse: in serverless, warm invocations share this module-level connection. */
export function ensureStore() {
  if (store) return Promise.resolve(store);
  initPromise ??= initStore().catch((err) => { initPromise = null; throw err; }); // retry on next request
  return initPromise;
}

export async function initStore() {
  if (config.store === "memory") {
    store = createMemoryStore();
  } else {
    const { createMongoStore } = await import("./stores/mongoStore.js");
    store = await createMongoStore(config.mongoUri);
  }
  return store;
}

export function setStore(s) {
  store = s;
}

export function getStore() {
  if (!store) throw new Error("Store not initialised. Call initStore() first.");
  return store;
}
