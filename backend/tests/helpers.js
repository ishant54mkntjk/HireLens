// Shared test setup: in-memory store, sample data indexed once, and a fake LLM.
process.env.STORE = "memory";
process.env.LLM_API_KEY = "test";
process.env.LLM_MODEL = "test-model";
process.env.RATE_LIMIT_ASK_PER_MIN = "3";

const { initStore } = await import("../src/store.js");
const { seedSamples } = await import("../src/seed.js");
const { setChatImpl } = await import("../src/llm.js");
const { register } = await import("../src/auth.js");

export const store = await initStore();
// One registered user who owns the sample data; tests that need HTTP use their token.
export const { user, token } = await register({ name: "Test Recruiter", email: "test@example.com", password: "password123" });
export const OWNER = user.id;
await seedSamples({ ownerId: OWNER, quiet: true });
export const auth = (req) => req.set("Authorization", `Bearer ${token}`);

/** Replace the LLM. `reply` is a string or a function of the messages. Returns the list of calls. */
export function fakeLLM(reply) {
  const calls = [];
  setChatImpl(async ({ messages }) => {
    calls.push(messages);
    return { text: typeof reply === "function" ? reply(messages) : reply, promptTokens: 100, completionTokens: 20 };
  });
  return calls;
}
