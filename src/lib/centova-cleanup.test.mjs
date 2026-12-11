import assert from "node:assert/strict";
import test from "node:test";

import { isAlreadyMissingCentovaTrack } from "./centova-cleanup.mjs";

test("treats a missing previous Centova track as already cleaned up", () => {
  assert.equal(
    isAlreadyMissingCentovaTrack(new Error("No matching tracks found")),
    true,
  );
});

test("does not suppress other Centova removal failures", () => {
  assert.equal(isAlreadyMissingCentovaTrack(new Error("Authentication failed")), false);
});
