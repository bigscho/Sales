import assert from "node:assert/strict";
import test from "node:test";
import { mergeWorklistWithLive } from "./worklist-display";
import type { WorklistRow } from "./worklist";
import type { LiveDemoDisplay } from "@/lib/demo-coordinator/live-sync";

const dbRow = (over: Partial<WorklistRow> = {}): WorklistRow => ({
  bookingId: "b1",
  prospectName: "Ada Agent",
  prospectFirstName: "Ada",
  prospectPhone: "+13135550100",
  prospectEmail: "ada@example.com",
  demoDate: "2026-12-21T18:00:00.000Z",
  demoTimeLabel: "1:00 PM EST",
  prospectTimezone: "America/New_York",
  closerName: "Colin",
  setterName: null,
  inviteStatus: null,
  caseType: "single",
  addressVariable: "123 Main",
  addressSource: "calendly",
  ambiguous: false,
  emailCount: 1,
  body: "the t1 text",
  groupId: "grp1",
  sendable: true,
  skipReason: null,
  blockReason: null,
  sendStatus: "not_sent",
  sentDryRun: false,
  sentAt: null,
  ...over,
});

const liveItem = (over: Partial<LiveDemoDisplay> = {}): LiveDemoDisplay => ({
  sourceKey: "calendly:uuid-9",
  bookingId: null,
  calendlyEventUuid: "uuid-9",
  gcalEventId: null,
  demoDate: "2026-12-21T20:00:00.000Z",
  demoDateEt: "2026-12-21",
  prospectName: "Daysi Quiles",
  prospectEmail: "daysi@example.com",
  prospectPhone: "+14258706396",
  prospectTimezone: "America/New_York",
  listingAddress: null,
  addressKind: "none",
  setterId: null,
  setterName: null,
  bookedBy: null,
  solomonOwned: false,
  closerName: null,
  calendarLabel: "Cold email calendar",
  htmlLink: null,
  groupId: "grp2",
  groupLastInboundAt: null,
  inviteStatus: null,
  demoStatus: null,
  dbMismatch: true,
  statusMismatch: false,
  optedOut: false,
  possibleDuplicate: false,
  bookingCreatedAt: null,
  movedFrom: null,
  sources: ["calendly"],
  ...over,
});

test("live-only rows are added with sendable: false and blockReason: live_only", () => {
  const rows = mergeWorklistWithLive([dbRow()], [liveItem()]);
  assert.equal(rows.length, 2);
  const live = rows.find((r) => r.rowSource === "live")!;
  assert.equal(live.sendable, false);
  assert.equal(live.blockReason, "live_only");
  assert.equal(live.prospectName, "Daysi Quiles");
  assert.equal(live.body, "");
  // DB rows are untouched.
  const db = rows.find((r) => r.rowSource === "db")!;
  assert.equal(db.sendable, true);
  assert.equal(db.body, "the t1 text");
});

test("live item matching a DB row by bookingId does not duplicate; badges are display-only", () => {
  const rows = mergeWorklistWithLive(
    [dbRow()],
    [liveItem({ bookingId: "b1", movedFrom: "2026-12-21T17:00:00.000Z", dbMismatch: false })]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].liveBadge, "moved");
  assert.equal(rows[0].sendable, true); // display-only — sendability never changes
});

test("statusMismatch shows a canceled badge without touching the row", () => {
  const rows = mergeWorklistWithLive(
    [dbRow()],
    [liveItem({ bookingId: "b1", statusMismatch: true, dbMismatch: false })]
  );
  assert.equal(rows[0].liveBadge, "canceled");
  assert.equal(rows[0].sendStatus, "not_sent");
});

test("live item sharing a DB row's email is the same meeting — skipped", () => {
  const rows = mergeWorklistWithLive(
    [dbRow()],
    [liveItem({ prospectEmail: "ADA@example.com", bookingId: null })]
  );
  assert.equal(rows.length, 1);
});

test("terminal live items never surface", () => {
  for (const status of ["cancelled", "showed", "no_show"]) {
    const rows = mergeWorklistWithLive([], [liveItem({ demoStatus: status })]);
    assert.equal(rows.length, 0);
  }
});

test("live-only rows never carry a sendable body even with an address", () => {
  const rows = mergeWorklistWithLive(
    [],
    [liveItem({ addressKind: "listing", listingAddress: "500 Oak Ave" })]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sendable, false);
  assert.equal(rows[0].addressVariable, "500 Oak Ave");
  assert.equal(rows[0].addressSource, "calendly");
});
