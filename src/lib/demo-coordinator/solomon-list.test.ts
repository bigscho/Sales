import assert from "node:assert/strict";
import test from "node:test";
import {
  solomonFallbackBookingVisible,
  solomonFallbackWrite,
  splitSolomonToday,
  splitSolomonTomorrow,
  updatedAgoLabel,
} from "./solomon-list";
import { etDateString, resolveNextDemoDay } from "./et-days";
import { keepDbOnlyDemo } from "./live-demos";

const NOW = new Date("2026-12-30T23:15:00Z"); // 6:15 PM ET

test("Solomon's next call day skips empty weekend and holiday days", () => {
  // Thu Dec 31, 2026. Solomon has no demos Jan 1-3 and 7 on Mon Jan 4.
  const now = new Date("2026-12-31T17:00:00Z");
  assert.equal(etDateString(now), "2026-12-31");
  const solomonDays = new Set(["2027-01-04"]);
  const next = resolveNextDemoDay(now, (ymd) => solomonDays.has(ymd));
  assert.equal(next.targetYmd, "2027-01-04");
  assert.deepEqual(next.skippedDays, ["Fri", "Sat", "Sun"]);
  // Mia's day picker can land on a different day; Solomon's set is independent.
  const miaDays = new Set(["2027-01-02"]);
  assert.equal(resolveNextDemoDay(now, (ymd) => miaDays.has(ymd)).targetYmd, "2027-01-02");
});

test("fallback hides non-demo meetings and bookings with no email or phone", () => {
  const base = {
    prospectEmail: "pat@example.com",
    prospectPhone: "3135550100",
    demoStatus: "pending",
    hasStoredItem: false,
  };
  assert.equal(
    solomonFallbackBookingVisible({
      ...base,
      prospectName: "Pat Prospect",
      keepDemo: keepDbOnlyDemo({ prospectName: "Pat Prospect", prospectEmail: base.prospectEmail, prospectPhone: base.prospectPhone }),
    }),
    true
  );
  assert.equal(
    solomonFallbackBookingVisible({
      ...base,
      prospectName: "Grassfed SDR Training — Day 1 Kickoff & Tech Onboarding",
      keepDemo: keepDbOnlyDemo({
        prospectName: "Grassfed SDR Training — Day 1 Kickoff & Tech Onboarding",
        prospectEmail: base.prospectEmail,
        prospectPhone: base.prospectPhone,
      }),
    }),
    false
  );
  assert.equal(
    solomonFallbackBookingVisible({
      ...base,
      prospectName: "No Contact",
      prospectEmail: null,
      prospectPhone: null,
      keepDemo: true,
    }),
    false
  );
});

test("fallback shows a cancelled demo only when its confirm row already exists", () => {
  const cancelled = {
    prospectName: "Jade Cancel",
    prospectEmail: "jade@example.com",
    prospectPhone: "3135550204",
    demoStatus: "cancelled",
    keepDemo: true,
  };
  assert.equal(solomonFallbackBookingVisible({ ...cancelled, hasStoredItem: false }), false);
  assert.equal(solomonFallbackBookingVisible({ ...cancelled, hasStoredItem: true }), true);
});

test("fallback never updates an existing confirm row", () => {
  assert.equal(solomonFallbackWrite(true), "skip");
  assert.equal(solomonFallbackWrite(false), "create");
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
