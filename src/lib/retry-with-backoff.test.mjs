import assert from "node:assert/strict";
import test from "node:test";
import { retryWithBackoff } from "./retry-with-backoff.mjs";

test("returns immediately when the first attempt succeeds", async () => {
  const attempts = [];
  const sleeps = [];

  const result = await retryWithBackoff(
    async (attempt) => {
      attempts.push(attempt);
      return { success: true, message: "attached" };
    },
    { delays: [0, 5, 10], sleep: async (delay) => sleeps.push(delay) },
  );

  assert.deepEqual(attempts, [1]);
  assert.deepEqual(sleeps, []);
  assert.equal(result.message, "attached");
});

test("backs off until a delayed operation succeeds", async () => {
  const attempts = [];
  const sleeps = [];

  const result = await retryWithBackoff(
    async (attempt) => {
      attempts.push(attempt);
      return attempt === 3
        ? { success: true, message: "indexed" }
        : { success: false, message: `not indexed on attempt ${attempt}` };
    },
    { delays: [0, 5, 10, 20], sleep: async (delay) => sleeps.push(delay) },
  );

  assert.deepEqual(attempts, [1, 2, 3]);
  assert.deepEqual(sleeps, [5, 10]);
  assert.equal(result.message, "indexed");
});

test("returns the final detailed failure after exhausting retries", async () => {
  const result = await retryWithBackoff(
    async (attempt) => ({ success: false, message: `failure ${attempt}` }),
    { delays: [0, 1, 2], sleep: async () => {} },
  );

  assert.deepEqual(result, { success: false, message: "failure 3" });
});
