// [HL-SEC-01] On Vercel the API must refuse to start without an explicit JWT_SECRET.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../src/config.js";

test("validateConfig rejects a missing JWT_SECRET on Vercel", () => {
  const saved = { VERCEL: process.env.VERCEL, JWT_SECRET: process.env.JWT_SECRET };
  try {
    process.env.VERCEL = "1";
    delete process.env.JWT_SECRET;
    assert.throws(() => validateConfig(), /On Vercel set JWT_SECRET/);
  } finally {
    for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
  }
});
