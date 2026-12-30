import assert from "node:assert/strict";
import test from "node:test";
import {
  splitSolomonToday,
  splitSolomonTomorrow,
  updatedAgoLabel,
} from "./solomon-list";
import { etDateString, shiftYmd } from "./et-days";

const NOW = new Date("2026-12-30T23:15:00Z"); // 6:15 PM ET

test("Solomon's call day is tomorrow even when today is crowded", () => {
  const today = etDateString(NOW);
  assert.equal(today, "2026-12-30");
  assert.equal(shiftYmd(today, 1), "2026-12-31");
});

test("today splits upcoming, earlier, and cancelled", () => {
  const split = splitSolomonToday(
    [
      { id: "past", demoDate: "2026-12-30T18:00:00.000Z", confirmStatus: "pending", demoStatus: "pending" },
      { id: "later", demoDate: "2026-12-31T01:00:00.000Z", confirmStatus: "pending", demoStatus: "pending" },
      { id: "cancel", demoDate: "2026-12-30T20:00:00.000Z", confirmStatus: "cancelled", demoStatus: "cancelled" },
    ],
    NOW
  );
  assert.deepEqual(split.upcoming.map((r) => r.id), ["later"]);
  assert.deepEqual(split.earlier.map((r) => r.id), ["past"]);
  assert.deepEqual(split.cancelled.map((r) => r.id), ["cancel"]);
});

test("tomorrow keeps cancelled demos out of the call list", () => {
  const split = splitSolomonTomorrow([
    { id: "call", confirmStatus: "pending", demoStatus: "pending", demoDate: "2026-12-31T18:00:00.000Z" },
    { id: "gone", confirmStatus: "pending", demoStatus: "cancelled", demoDate: "2026-12-31T19:00:00.000Z" },
  ]);
  assert.deepEqual(split.active.map((r) => r.id), ["call"]);
  assert.deepEqual(split.cancelled.map((r) => r.id), ["gone"]);
});

test("updated-ago label stays readable", () => {
  assert.equal(updatedAgoLabel(1_000, 5_000), "Updated just now");
  assert.equal(updatedAgoLabel(0, 25_000), "Updated 25s ago");
  assert.equal(updatedAgoLabel(0, 120_000), "Updated 2 min ago");
});
