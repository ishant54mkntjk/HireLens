import assert from "node:assert/strict";
import { test } from "node:test";
import OpenAI from "openai";
import "./helpers.js";
import { isTransient, withRetry } from "../src/llm.js";

const apiError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test("retries transient errors, then succeeds", async () => {
  let n = 0;
  const result = await withRetry(async () => { if (++n < 3) throw apiError(429); return "ok"; }, { baseMs: 1 });
  assert.equal(result, "ok");
  assert.equal(n, 3);
});

test("does not retry a 400", async () => {
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw apiError(400); }, { baseMs: 1 }));
  assert.equal(n, 1);
});

test("gives up after max attempts", async () => {
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw apiError(503); }, { attempts: 3, baseMs: 1 }));
  assert.equal(n, 3);
});

test("timeouts and connection errors count as transient", () => {
  assert.ok(isTransient(new OpenAI.APIConnectionTimeoutError()));
  assert.ok(!isTransient(apiError(401)));
});
