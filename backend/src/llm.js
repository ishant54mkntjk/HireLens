// One place for LLM calls: timeout, retries with exponential backoff, token usage and cost.
import OpenAI from "openai";
import { config } from "./config.js";

export class LLMNotConfiguredError extends Error {}

let client = null;
function getClient() {
  if (!config.llmApiKey || !config.llmModel) {
    throw new LLMNotConfiguredError("Set LLM_API_KEY and LLM_MODEL in backend/.env");
  }
  // maxRetries: 0 because withRetry() below owns the retry policy, so it is explicit and visible.
  return (client ??= new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl,
    timeout: config.llmTimeoutMs, maxRetries: 0 }));
}

/** Errors worth retrying: rate limits (429), server errors (5xx), timeouts and network failures. */
export function isTransient(err) {
  if (err instanceof OpenAI.APIConnectionError) return true; // includes timeouts
  const status = err?.status;
  return status === 429 || (status >= 500 && status < 600);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withRetry(fn, { attempts = config.llmMaxAttempts, baseMs = 1000, maxMs = 10000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !isTransient(err)) throw err; // a 400 would just fail again
      const delay = Math.min(maxMs, baseMs * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4); // backoff + jitter
      await sleep(delay);
    }
  }
}

let chatImpl = async ({ messages, json = false, maxTokens = 600 }) => {
  const resp = await withRetry(() => getClient().chat.completions.create({
    model: config.llmModel, messages, temperature: 0, max_tokens: maxTokens,
    ...(json && { response_format: { type: "json_object" } }),
  }));
  const usage = resp.usage ?? {};
  return { text: (resp.choices[0]?.message?.content ?? "").trim(),
    promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0 };
};

/** Returns { text, promptTokens, completionTokens, totalTokens, costUsd }. */
export async function chat(opts) {
  const r = await chatImpl(opts);
  const costUsd = (r.promptTokens * config.priceInPerM + r.completionTokens * config.priceOutPerM) / 1e6;
  return { ...r, totalTokens: r.promptTokens + r.completionTokens, costUsd };
}

/** Tests replace the real LLM with a fake. */
export function setChatImpl(fn) {
  chatImpl = fn;
}
