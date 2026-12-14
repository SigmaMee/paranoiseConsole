import test from "node:test";
import assert from "node:assert/strict";
import { artworkRadioShowFromCalendarTitle } from "./artwork-calendar-title.mjs";

test("keeps the canonical show name when the occurrence title matches", () => {
  assert.equal(
    artworkRadioShowFromCalendarTitle("Resident", "Radio Show", "Resident - Radio Show"),
    "Radio Show",
  );
});

test("ignores cosmetic differences in canonical occurrence titles", () => {
  assert.equal(
    artworkRadioShowFromCalendarTitle("Resident", "Radio Show", " resident  —  RADIO SHOW "),
    "Radio Show",
  );
});

test("uses the occurrence-specific show name without duplicating the producer", () => {
  assert.equal(
    artworkRadioShowFromCalendarTitle(
      "Resident",
      "Radio Show",
      "Resident - Radio Show ft. Guest",
    ),
    "Radio Show ft. Guest",
  );
});

test("preserves an exceptional calendar title that does not use canonical naming", () => {
  assert.equal(
    artworkRadioShowFromCalendarTitle("Resident", "Radio Show", "Special anniversary broadcast"),
    "Special anniversary broadcast",
  );
});

test("falls back to the canonical show when the calendar title is unavailable", () => {
  assert.equal(
    artworkRadioShowFromCalendarTitle("Resident", "Radio Show", null),
    "Radio Show",
  );
});
