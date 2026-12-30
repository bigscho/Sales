import assert from "node:assert/strict";
import test from "node:test";
import { emailRecord, removableEmailLabels, retryableEmail } from "./email-lifecycle";
import type { IncomingEmail } from "./email-filter";
import {
  coordinatorConversationLabelUpdate,
  demoEmailRouteLabelIds,
  sameDayRescheduleLabelIds,
  withMiaInboxParent,
} from "./missive-labels";

const ENV = {
  MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "lab-email",
  MISSIVE_LABEL_TODAYS_DEMOS_ID: "lab-today",
  MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID: "lab-tomorrow",
  MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID: "lab-resched",
  MISSIVE_LABEL_MIA_INBOX_ID: "lab-demos",
};

test("email and same-day routing include parent Demos", () => {
  assert.deepEqual(demoEmailRouteLabelIds(ENV), ["lab-email", "lab-demos"]);
  assert.deepEqual(withMiaInboxParent(["lab-today"], ENV), ["lab-today", "lab-demos"]);
  assert.deepEqual(withMiaInboxParent(["lab-tomorrow"], ENV), ["lab-tomorrow", "lab-demos"]);
  assert.deepEqual(sameDayRescheduleLabelIds(ENV), ["lab-resched", "lab-demos"]);
});

test("unset MISSIVE_LABEL_MIA_INBOX_ID is a no-op", () => {
  const env = { ...ENV, MISSIVE_LABEL_MIA_INBOX_ID: undefined };
  assert.deepEqual(demoEmailRouteLabelIds(env), ["lab-email"]);
  assert.deepEqual(withMiaInboxParent(["lab-today"], env), ["lab-today"]);
  assert.deepEqual(sameDayRescheduleLabelIds(env), ["lab-resched"]);
  const update = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-22",
    today: "2026-12-22",
    nextDemoDay: "2026-12-23",
    hasOpenReschedule: false,
    labels: {
      today: "lab-today",
      tomorrow: "lab-tomorrow",
      sameDay: "lab-resched",
    },
  });
  assert.equal(update.add.includes("lab-demos"), false);
  assert.equal(update.remove.includes("lab-demos"), false);
});

test("a request expires at rollover even when its demo moves from Tomorrow to Today", () => {
  const labels = {
    today: "lab-today",
    tomorrow: "lab-tomorrow",
    sameDay: "lab-resched",
    miaInbox: "lab-demos",
  };
  const tomorrow = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-23",
    today: "2026-12-22",
    nextDemoDay: "2026-12-23",
    hasOpenReschedule: true,
    labels,
  });
  assert.deepEqual(tomorrow.add, ["lab-tomorrow", "lab-resched", "lab-demos"]);
  assert.equal(tomorrow.remove.includes("lab-today"), true);
  assert.equal(tomorrow.remove.includes("lab-demos"), false);

  const today = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-23",
    today: "2026-12-23",
    nextDemoDay: "2026-12-24",
    hasOpenReschedule: false,
    labels,
  });
  assert.deepEqual(today.add, ["lab-today"]);
  assert.equal(today.remove.includes("lab-tomorrow"), true);
  assert.equal(today.remove.includes("lab-demos"), true);
});

test("parent Demos is removed on SendBlue threads once all 3 category subtags are gone", () => {
  const update = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-21",
    today: "2026-12-22",
    nextDemoDay: "2026-12-23",
    hasOpenReschedule: false,
    labels: {
      today: "lab-today",
      tomorrow: "lab-tomorrow",
      sameDay: "lab-resched",
      miaInbox: "lab-demos",
    },
  });
  assert.deepEqual(update.add, []);
  assert.deepEqual(update.remove, ["lab-today", "lab-tomorrow", "lab-resched", "lab-demos"]);
});

test("open same-day reschedule keeps parent Demos even after the demo day", () => {
  const update = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-21",
    today: "2026-12-22",
    nextDemoDay: "2026-12-23",
    hasOpenReschedule: true,
    labels: {
      today: "lab-today",
      tomorrow: "lab-tomorrow",
      sameDay: "lab-resched",
      miaInbox: "lab-demos",
    },
  });
  assert.deepEqual(update.add, ["lab-resched", "lab-demos"]);
  assert.equal(update.remove.includes("lab-demos"), false);
});

test("refresh label sync never adds or removes Demo Emails", () => {
  const update = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-21",
    today: "2026-12-22",
    nextDemoDay: "2026-12-23",
    hasOpenReschedule: false,
    labels: {
      today: "lab-today",
      tomorrow: "lab-tomorrow",
      sameDay: "lab-resched",
      miaInbox: "lab-demos",
    },
  });
  assert.equal(update.add.includes("lab-email"), false);
  assert.equal(update.remove.includes("lab-email"), false);
});

test("day-only chats never enter Demos on refresh or overnight rollover", () => {
  const base = {
    demoDay: "2026-12-23", today: "2026-12-22", nextDemoDay: "2026-12-23", hasOpenReschedule: false,
    labels: { today: "today", tomorrow: "next", sameDay: "requests", miaInbox: "demos" },
  };
  assert.deepEqual(coordinatorConversationLabelUpdate(base).add, ["next"]);
  assert.deepEqual(coordinatorConversationLabelUpdate({ ...base, today: base.demoDay }).add, ["today"]);
  assert.deepEqual(coordinatorConversationLabelUpdate({ ...base, hasOpenReschedule: true }).add, ["next", "requests", "demos"]);
  assert.deepEqual(coordinatorConversationLabelUpdate({ ...base, demoDay: null }).add, []);
});

test("text refresh leaves a managed email action alone, even on a merged day roster", () => {
  const input = {
    demoDay: "today", today: "today", nextDemoDay: "next", hasOpenReschedule: false,
    hasManagedEmailChange: true,
    labels: { today: "today", tomorrow: "next", sameDay: "requests", miaInbox: "demos" },
  };
  assert.deepEqual(coordinatorConversationLabelUpdate(input), { add: ["today"], remove: ["next", "requests"] });
  assert.deepEqual(coordinatorConversationLabelUpdate({ ...input, hasOpenReschedule: true }).add, ["today", "requests", "demos"]);
  // Reference mail never owned the parent and must not remove it.
  assert.deepEqual(removableEmailLabels(["lab-demos", "lab-email"], ENV, false), ["lab-email"]);
});

const arrival = new Date("2026-12-30T16:15Z");
const inbound: IncomingEmail = {
  conversationId: "conversation", messageId: "message", receivedAt: arrival,
  fromEmail: "pat@example.org", fromName: "Pat Agent", toEmails: ["admin@grassfed.tech"],
  subject: "", body: "", preview: "", ccEmails: [], headers: {},
};

test("a cancellation beats a same-second reference in either webhook order", () => {
  const demo = {
    key: "booking:1", demoDate: arrival, status: "pending", openRequest: false,
    name: "Pat Agent", phone: null, email: "pat@example.org",
  };
  const update = { demo, kind: "update", action: "route_to_mia", reason: "calendar_update" } as const;
  const cancellation = { ...update, kind: "cancel", reason: "calendar_cancel" } as const;
  const other = { ...inbound, messageId: "other" };
  const reference = emailRecord(inbound, update, arrival);
  const change = emailRecord(other, cancellation, arrival, reference);
  assert.equal(change?.kind, "cancel");
  assert.equal(emailRecord(inbound, update, arrival, change), null);
});

test("unmatched scheduling mail retries when booking ingestion lags, including human changes", () => {
  const missing = { reason: "no_unique_demo", action: "skip" } as const;
  for (const subject of ["Canceled: Agent", "Cancelled: Agent", "Updated: Pat", "Updated invitation: Pat", "Proposed new time: Pat", "Declined: Pat"]) {
    assert.equal(retryableEmail({ ...inbound, subject }, missing), true, subject);
  }
  assert.equal(retryableEmail({ ...inbound, body: "Please cancel." }, missing), true);
  assert.equal(retryableEmail({ ...inbound, body: "Can we move this to Friday?" }, missing), true);
  assert.equal(retryableEmail({ ...inbound, body: "Thanks" }, missing), false);
  assert.equal(retryableEmail({ ...inbound, body: "Please cancel." }, { action: "skip", reason: "promo_reply" }), false);
});
