import assert from "node:assert/strict";
import test from "node:test";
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

test("recent prospect activity keeps Demos through Tomorrow's Confirms → Today's Demos rollover", () => {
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
    hasOpenReschedule: false,
    hasActivity: true,
    labels,
  });
  assert.deepEqual(tomorrow.add, ["lab-tomorrow", "lab-demos"]);
  assert.equal(tomorrow.remove.includes("lab-today"), true);
  assert.equal(tomorrow.remove.includes("lab-demos"), false);

  const today = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-23",
    today: "2026-12-23",
    nextDemoDay: "2026-12-24",
    hasOpenReschedule: false,
    hasActivity: true,
    labels,
  });
  assert.deepEqual(today.add, ["lab-today", "lab-demos"]);
  assert.equal(today.remove.includes("lab-tomorrow"), true);
  assert.equal(today.remove.includes("lab-demos"), false);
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
  const legacy = coordinatorConversationLabelUpdate({ ...base, preserveExistingParent: true });
  assert.ok(!legacy.add.includes("demos") && !legacy.remove.includes("demos"));
  assert.deepEqual(coordinatorConversationLabelUpdate({ ...base, hasOpenReschedule: true }).add, ["next", "requests", "demos"]);
  assert.deepEqual(coordinatorConversationLabelUpdate({ ...base, demoDay: null, hasActivity: true }).add, ["demos"]);
});
