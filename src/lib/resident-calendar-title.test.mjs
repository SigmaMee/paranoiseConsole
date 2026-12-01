import assert from "node:assert/strict";
import test from "node:test";
import { renamedResidentEventTitle } from "./resident-calendar-title.mjs";

test("writes renamed Calendar titles with the canonical spaced hyphen", () => {
  assert.equal(
    renamedResidentEventTitle("Ntavisia Brave - Mouth Of The Night", "Ntavisia Brave", "Ntavisia"),
    "Ntavisia - Mouth Of The Night",
  );
});

test("normalizes legacy dash separators when renaming", () => {
  assert.equal(
    renamedResidentEventTitle("Jacquez – Elusive Soundscapes", "Jacquez", "New Jacquez"),
    "New Jacquez - Elusive Soundscapes",
  );
  assert.equal(
    renamedResidentEventTitle("Jacquez — Elusive Soundscapes", "Jacquez", "New Jacquez"),
    "New Jacquez - Elusive Soundscapes",
  );
});

test("preserves the fallback behavior while using the canonical separator", () => {
  assert.equal(renamedResidentEventTitle("Ntavisia Brave", "Ntavisia Brave", "Ntavisia"), "Ntavisia");
  assert.equal(
    renamedResidentEventTitle("Mouth Of The Night", "Ntavisia Brave", "Ntavisia"),
    "Ntavisia - Mouth Of The Night",
  );
});
