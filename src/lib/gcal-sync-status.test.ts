import assert from "node:assert/strict";
import test from "node:test";
import {
  formatCalendarNotShared,
  gcalSyncLogUpdate,
  gcalSyncSucceeded,
  isCalendarNotSharedStatus,
} from "./gcal-sync-status";

test("403 and 404 are not-shared; other statuses are real API errors", () => {
  assert.equal(isCalendarNotSharedStatus(403), true);
  assert.equal(isCalendarNotSharedStatus(404), true);
  assert.equal(isCalendarNotSharedStatus(401), false);
  assert.equal(isCalendarNotSharedStatus(500), false);
  assert.equal(isCalendarNotSharedStatus(200), false);
});

test("a clean poll is success with no error message", () => {
  const log = gcalSyncLogUpdate({ errors: [], skippedNotShared: [], calendarsAttempted: 4 });
  assert.deepEqual(log, { status: "success", errorMessage: null });
});

test("skipped shared calendars are a partial failure naming each email and HTTP status", () => {
  const log = gcalSyncLogUpdate({
    errors: [],
    skippedNotShared: [
      { email: "admin@grassfed.tech", httpStatus: 403 },
      { email: "colin@grassfed.tech", httpStatus: 404 },
    ],
    calendarsAttempted: 4,
  });
  assert.equal(log.status, "partial");
  assert.match(log.errorMessage || "", /admin@grassfed\.tech HTTP 403/);
  assert.match(log.errorMessage || "", /colin@grassfed\.tech HTTP 404/);
  assert.match(log.errorMessage || "", /not shared with the service account/);
});

test("every calendar not shared is an error, still naming each calendar", () => {
  const log = gcalSyncLogUpdate({
    errors: [],
    skippedNotShared: [
      { email: "colin@grsfd.co", httpStatus: 404 },
      { email: "matthew@grsfd.co", httpStatus: 404 },
    ],
    calendarsAttempted: 2,
  });
  assert.equal(log.status, "error");
  assert.match(log.errorMessage || "", /colin@grsfd\.co HTTP 404/);
  assert.match(log.errorMessage || "", /matthew@grsfd\.co HTTP 404/);
});

test("a hard API error with no skips stays an error and keeps the error text", () => {
  const log = gcalSyncLogUpdate({
    errors: ["API error for colin@grsfd.co: 500 boom"],
    skippedNotShared: [],
    calendarsAttempted: 4,
  });
  assert.equal(log.status, "error");
  assert.equal(log.errorMessage, "API error for colin@grsfd.co: 500 boom");
});

test("skips plus a hard error on a calendar that was polled stay partial and include both", () => {
  const log = gcalSyncLogUpdate({
    errors: ["API error for matthew@grsfd.co: 500 boom"],
    skippedNotShared: [{ email: "admin@grassfed.tech", httpStatus: 403 }],
    calendarsAttempted: 4,
  });
  assert.equal(log.status, "partial");
  assert.match(log.errorMessage || "", /matthew@grsfd\.co: 500 boom/);
  assert.match(log.errorMessage || "", /admin@grassfed\.tech HTTP 403/);
});

test("the log line is capped at 500 characters", () => {
  const log = gcalSyncLogUpdate({
    errors: ["x".repeat(600)],
    skippedNotShared: [],
    calendarsAttempted: 1,
  });
  assert.equal(log.errorMessage?.length, 500);
});

test("the sync response succeeds unless every calendar was not shared", () => {
  assert.equal(gcalSyncSucceeded({ status: "success", skippedCount: 0, calendarsAttempted: 4 }), true);
  assert.equal(gcalSyncSucceeded({ status: "partial", skippedCount: 2, calendarsAttempted: 4 }), true);
  assert.equal(gcalSyncSucceeded({ status: "error", skippedCount: 0, calendarsAttempted: 4 }), true);
  assert.equal(gcalSyncSucceeded({ status: "error", skippedCount: 4, calendarsAttempted: 4 }), false);
});

test("format includes the email and status", () => {
  assert.equal(
    formatCalendarNotShared({ email: "admin@grassfed.tech", httpStatus: 403 }),
    "admin@grassfed.tech HTTP 403 (calendar not shared with the service account)"
  );
});
