import assert from "node:assert/strict";
import test from "node:test";
import {
  etDateString,
  etDayBoundsUtc,
  etWeekdayShort,
  isValidYmd,
  resolveNextDemoDay,
  shiftYmd,
} from "./et-days";

test("winter rollover: 04:59Z is still yesterday ET, 05:00Z is midnight", () => {
  assert.equal(etDateString(new Date("2026-01-15T04:59:00Z")), "2026-01-14");
  assert.equal(etDateString(new Date("2026-01-15T05:00:00Z")), "2026-01-15");
});

test("summer rollover: 03:59Z is still yesterday ET, 04:00Z is midnight", () => {
  assert.equal(etDateString(new Date("2026-07-15T03:59:00Z")), "2026-07-14");
  assert.equal(etDateString(new Date("2026-07-15T04:00:00Z")), "2026-07-15");
});

test("winter day bounds are exact EST midnights", () => {
  const { startUtc, endUtc } = etDayBoundsUtc("2026-01-15");
  assert.equal(startUtc.toISOString(), "2026-01-15T05:00:00.000Z");
  assert.equal(endUtc.toISOString(), "2026-01-16T05:00:00.000Z");
});

test("DST spring-forward day (Mar 8, 2026) is a 23-hour window", () => {
  const { startUtc, endUtc } = etDayBoundsUtc("2026-03-08");
  assert.equal(startUtc.toISOString(), "2026-03-08T05:00:00.000Z"); // EST midnight
  assert.equal(endUtc.toISOString(), "2026-03-09T04:00:00.000Z"); // EDT midnight
  assert.equal(endUtc.getTime() - startUtc.getTime(), 23 * 60 * 60 * 1000);
});

test("DST spring-forward day (Mar 14, 2027) is a 23-hour window", () => {
  const { startUtc, endUtc } = etDayBoundsUtc("2027-03-14");
  assert.equal(endUtc.getTime() - startUtc.getTime(), 23 * 60 * 60 * 1000);
});

test("DST fall-back day (Nov 1, 2026) is a 25-hour window", () => {
  const { startUtc, endUtc } = etDayBoundsUtc("2026-11-01");
  assert.equal(startUtc.toISOString(), "2026-11-01T04:00:00.000Z"); // EDT midnight
  assert.equal(endUtc.toISOString(), "2026-11-02T05:00:00.000Z"); // EST midnight
  assert.equal(endUtc.getTime() - startUtc.getTime(), 25 * 60 * 60 * 1000);
});

test("a demo at 11:30 PM ET lands on its ET date, not the UTC date", () => {
  // 2026-12-21 23:30 ET = 2026-12-22 04:30 UTC
  assert.equal(etDateString(new Date("2026-12-22T04:30:00Z")), "2026-12-21");
});

// 2026-12-18 is a Friday.
const FRIDAY_NOON = new Date("2026-12-18T17:00:00Z");

test("Next Demo Day: Friday with no weekend demos resolves to Monday", () => {
  const demoDays = new Set(["2026-12-21", "2026-12-22"]);
  const r = resolveNextDemoDay(FRIDAY_NOON, (ymd) => demoDays.has(ymd));
  assert.equal(r.targetYmd, "2026-12-21");
  assert.deepEqual(r.skippedDays, ["Sat", "Sun"]);
});

test("Next Demo Day: Saturday with real demos resolves to Saturday", () => {
  const demoDays = new Set(["2026-12-19", "2026-12-21"]);
  const r = resolveNextDemoDay(FRIDAY_NOON, (ymd) => demoDays.has(ymd));
  assert.equal(r.targetYmd, "2026-12-19");
  assert.deepEqual(r.skippedDays, []);
});

test("Next Demo Day: Thursday with Friday demos resolves to Friday", () => {
  const thursday = new Date("2026-12-17T17:00:00Z");
  const r = resolveNextDemoDay(thursday, (ymd) => ymd === "2026-12-18");
  assert.equal(r.targetYmd, "2026-12-18");
  assert.deepEqual(r.skippedDays, []);
});

test("Next Demo Day: empty week falls back to +1 with no skips", () => {
  const r = resolveNextDemoDay(FRIDAY_NOON, () => false);
  assert.equal(r.targetYmd, "2026-12-19");
  assert.deepEqual(r.skippedDays, []);
});

test("shiftYmd crosses months and years", () => {
  assert.equal(shiftYmd("2026-12-31", 1), "2027-01-01");
  assert.equal(shiftYmd("2026-03-01", -1), "2026-02-28");
});

test("etWeekdayShort names ET days", () => {
  assert.equal(etWeekdayShort("2026-12-19"), "Sat");
  assert.equal(etWeekdayShort("2026-12-21"), "Mon");
});

test("isValidYmd accepts dates and rejects junk", () => {
  assert.equal(isValidYmd("2026-12-21"), true);
  assert.equal(isValidYmd("2026-13-01"), false);
  assert.equal(isValidYmd("next"), false);
  assert.equal(isValidYmd(null), false);
});
