import assert from "node:assert/strict";
import test from "node:test";
import { isRecoverableMultipartTransportError } from "./multipart-upload-recovery.mjs";

test("recovers explicit multipart timeouts", () => {
  assert.equal(
    isRecoverableMultipartTransportError(new Error("Part upload timed out.")),
    true,
  );
});

test("recovers browser network errors that can mask expired presigned URLs", () => {
  assert.equal(
    isRecoverableMultipartTransportError(
      new Error("Part 12 upload failed after 4 attempts. Part upload failed due to a network error."),
    ),
    true,
  );
});

test("does not restart multipart uploads for application errors", () => {
  assert.equal(
    isRecoverableMultipartTransportError(new Error("Failed to complete multipart upload.")),
    false,
  );
  assert.equal(
    isRecoverableMultipartTransportError(new Error("Part upload failed with status 400.")),
    false,
  );
});
