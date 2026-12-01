import assert from "node:assert/strict";
import test from "node:test";
import { calendarRenameTargetIds, renamedResidentEventTitle } from "./resident-calendar-title.mjs";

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

test("targets each recurring series master once and keeps standalone events", () => {
  const recurringInstances = Array.from({ length: 360 }, (_, index) => ({
    id: `series-master_${index}`,
    recurringEventId: "series-master",
  }));

  assert.deepEqual(
    calendarRenameTargetIds([
      ...recurringInstances,
      { id: "standalone-event" },
      { id: "another-series-instance", recurringEventId: "another-series-master" },
      {},
    ]),
    ["series-master", "standalone-event", "another-series-master"],
  );
});
