import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCallAction,
  normalizeCallLog,
  outcomeToConfirmStatus,
  type CallLogEntry,
} from "./call-log";

const entry = (n: number, outcome: CallLogEntry["outcome"] = "vm"): CallLogEntry => ({
  n,
  at: `2026-12-21T1${n}:00:00.000Z`,
  outcome,
});

test("logging requires a valid outcome", () => {
  const bad = applyCallAction([], {
    type: "logCall",
    outcome: "answered" as never,
    at: "2026-12-21T14:00:00Z",
  });
  assert.deepEqual(bad, { ok: false, error: "bad_outcome" });
});

test("logCall appends with contiguous numbering", () => {
  const r1 = applyCallAction([], { type: "logCall", outcome: "vm", at: "2026-12-21T14:00:00Z" });
  assert.equal(r1.ok, true);
  if (!r1.ok) return;
  assert.equal(r1.attempts, 1);
  assert.deepEqual(r1.log[0], { n: 1, at: "2026-12-21T14:00:00Z", outcome: "vm" });
});

test("caps at 3 calls", () => {
  const log = [entry(1), entry(2), entry(3)];
  const r = applyCallAction(log, { type: "logCall", outcome: "no_answer", at: "x" });
  assert.deepEqual(r, { ok: false, error: "max_calls" });
});

test("undo removes the entry, renumbers, and decrements attempts", () => {
  const log = [entry(1, "vm"), entry(2, "no_answer"), entry(3, "call_back")];
  const r = applyCallAction(log, { type: "removeCall", n: 2 });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.attempts, 2);
  assert.deepEqual(
    r.log.map((e) => [e.n, e.outcome]),
    [
      [1, "vm"],
      [2, "call_back"],
    ]
  );
  // After undo, a new call fits again.
  const r2 = applyCallAction(r.log, { type: "logCall", outcome: "confirmed", at: "y" });
  assert.equal(r2.ok, true);
});

test("editCall changes the outcome in place", () => {
  const log = [entry(1, "vm")];
  const r = applyCallAction(log, { type: "editCall", n: 1, outcome: "confirmed" });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.log[0].outcome, "confirmed");
  assert.equal(r.attempts, 1);
});

test("edit/remove on a missing index fails", () => {
  assert.deepEqual(applyCallAction([], { type: "removeCall", n: 1 }), {
    ok: false,
    error: "bad_index",
  });
  assert.deepEqual(applyCallAction([entry(1)], { type: "editCall", n: 9, outcome: "vm" }), {
    ok: false,
    error: "bad_index",
  });
});

test("sequential logs past the cap cannot exceed 3 (route serializes concurrency onto this)", () => {
  let log: CallLogEntry[] = [];
  let okCount = 0;
  for (let i = 0; i < 6; i++) {
    const r = applyCallAction(log, { type: "logCall", outcome: "vm", at: `t${i}` });
    if (r.ok) {
      log = r.log;
      okCount++;
    }
  }
  assert.equal(okCount, 3);
  assert.equal(log.length, 3);
});

test("normalizeCallLog drops junk and renumbers", () => {
  const raw = [
    { n: 7, at: "2026-12-21T14:00:00Z", outcome: "vm" },
    { bad: true },
    "nope",
    { n: 1, at: "2026-12-21T15:00:00Z", outcome: "confirmed" },
    { n: 2, at: "2026-12-21T16:00:00Z", outcome: "vm" },
    { n: 3, at: "2026-12-21T17:00:00Z", outcome: "vm" }, // over cap — dropped
  ];
  const log = normalizeCallLog(raw);
  assert.equal(log.length, 3);
  assert.deepEqual(
    log.map((e) => e.n),
    [1, 2, 3]
  );
  assert.deepEqual(normalizeCallLog("garbage"), []);
  assert.deepEqual(normalizeCallLog(null), []);
});

test("logCall can stamp who made the call without dropping it on normalize", () => {
  const r = applyCallAction([], {
    type: "logCall",
    outcome: "confirmed",
    at: "2026-12-21T14:00:00Z",
    by: "solomon",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.log[0].by, "solomon");
  const roundTrip = normalizeCallLog(r.log);
  assert.equal(roundTrip[0].by, "solomon");
});

test("outcome → confirmStatus mapping", () => {
  assert.equal(outcomeToConfirmStatus("confirmed"), "confirmed");
  assert.equal(outcomeToConfirmStatus("reschedule"), "reschedule_requested");
  assert.equal(outcomeToConfirmStatus("cancelled"), "cancelled");
  assert.equal(outcomeToConfirmStatus("vm"), "no_answer");
  assert.equal(outcomeToConfirmStatus("wrong_number"), "no_answer");
});
