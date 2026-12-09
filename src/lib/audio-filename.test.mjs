import assert from "node:assert/strict";
import test from "node:test";
import { canonicalAudioFilename } from "./audio-filename.mjs";

test("builds a stable audio filename from resident, show, and airing date", () => {
  assert.equal(
    canonicalAudioFilename("a-h2o", "A@H2O - Music Juice", "2026-12-08"),
    "a-h2o-music-juice-2026-12-08.mp3",
  );
});

test("normalizes alternate calendar separators and accented show names", () => {
  assert.equal(
    canonicalAudioFilename("resident-name", "Resident Name — Échos & Æther", "2027-01-03"),
    "resident-name-echos-aether-2027-01-03.mp3",
  );
});

test("uses the complete title when no resident separator is present", () => {
  assert.equal(
    canonicalAudioFilename("resident", "Guest Mix", "2027-02-14"),
    "resident-guest-mix-2027-02-14.mp3",
  );
});

test("rejects a non-ISO airing date", () => {
  assert.throws(
    () => canonicalAudioFilename("resident", "Resident - Show", "14-02-2027"),
    /valid airing date/,
  );
});

test("keeps canonical filenames within the upload filename limit", () => {
  const filename = canonicalAudioFilename("r".repeat(120), "Resident - " + "s".repeat(200), "2027-02-14");
  assert.equal(filename.length, 180);
  assert.match(filename, /-2027-02-14\.mp3$/);
});
