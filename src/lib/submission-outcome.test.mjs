import assert from "node:assert/strict";
import test from "node:test";

import { buildPartialFailureMessage } from "./submission-outcome.mjs";

test("partial failure feedback lists failures and omits successes", () => {
  assert.equal(
    buildPartialFailureMessage([
      { label: "FTP", result: { success: true, message: "Audio uploaded." } },
      { label: "Drive", result: { success: true, message: "Cover uploaded." } },
      { label: "Centova", result: { success: false, message: "Playlist update failed." } },
    ]),
    "Submission completed with partial failure. Centova: Playlist update failed.",
  );
});

test("partial failure feedback includes every failed destination", () => {
  assert.equal(
    buildPartialFailureMessage([
      { label: "FTP", result: { success: false, message: "Upload failed." } },
      { label: "Drive", result: { success: false, message: "Operation failed." } },
    ]),
    "Submission completed with partial failure. FTP: Upload failed. Drive: Operation failed.",
  );
});
