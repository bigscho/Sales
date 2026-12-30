import assert from "node:assert/strict";
import test from "node:test";
import {
  hasCustomOrder,
  mergeCustomOrder,
  orderStorageKey,
  parseSavedOrder,
  reorderKeys,
  sortChronological,
} from "./list-order";

const row = (sourceKey: string, demoDate: string) => ({ sourceKey, demoDate });

const morning = row("a", "2026-12-21T14:00:00.000Z"); // 9:00 ET
const midday = row("b", "2026-12-21T16:00:00.000Z"); // 11:00 ET
const afternoon = row("c", "2026-12-21T19:00:00.000Z"); // 2:00 ET
const late = row("d", "2026-12-21T21:00:00.000Z"); // 4:00 ET

test("storage key is tab + ET date", () => {
  assert.equal(orderStorageKey("confirms", "2026-12-21"), "mdc_order:confirms:2026-12-21");
  assert.equal(orderStorageKey("today", "2026-12-21"), "mdc_order:today:2026-12-21");
  assert.equal(orderStorageKey("solomon", "2026-12-21"), "mdc_order:solomon:2026-12-21");
});

test("reorderKeys moves a row up or down", () => {
  assert.deepEqual(reorderKeys(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
  assert.deepEqual(reorderKeys(["a", "b", "c"], "a", "c"), ["b", "c", "a"]);
  assert.deepEqual(reorderKeys(["a", "b", "c"], "b", "b"), ["a", "b", "c"]);
});

test("poll refresh preserves custom order instead of snapping back to time", () => {
  const saved = ["c", "a", "b"];
  const refreshed = [morning, midday, afternoon];
  const merged = mergeCustomOrder(saved, refreshed, sortChronological(refreshed));
  assert.deepEqual(
    merged.map((r) => r.sourceKey),
    ["c", "a", "b"]
  );
});

test("newly arrived demos append in chronological order without scrambling custom rows", () => {
  const saved = ["c", "a"];
  const refreshed = [morning, afternoon, late, midday];
  const merged = mergeCustomOrder(saved, refreshed, sortChronological(refreshed));
  assert.deepEqual(
    merged.map((r) => r.sourceKey),
    ["c", "a", "b", "d"]
  );
});

test("removed rows drop out and remaining custom order stays intact", () => {
  const saved = ["c", "a", "b"];
  const merged = mergeCustomOrder(saved, [morning, afternoon], sortChronological([morning, afternoon]));
  assert.deepEqual(
    merged.map((r) => r.sourceKey),
    ["c", "a"]
  );
});

test("reset / empty saved order returns the default chronological list", () => {
  const rows = [afternoon, morning, midday];
  const defaults = sortChronological(rows);
  assert.deepEqual(
    mergeCustomOrder(null, rows, defaults).map((r) => r.sourceKey),
    ["a", "b", "c"]
  );
  assert.equal(hasCustomOrder(null), false);
  assert.equal(hasCustomOrder(["c", "a"]), true);
});

test("parseSavedOrder ignores junk and empty payloads", () => {
  assert.equal(parseSavedOrder(null), null);
  assert.equal(parseSavedOrder("not-json"), null);
  assert.equal(parseSavedOrder("[]"), null);
  assert.deepEqual(parseSavedOrder('["c","a"]'), ["c", "a"]);
});
