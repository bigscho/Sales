import assert from "node:assert/strict";
import test from "node:test";
import {
  linkMissingDemoConversations,
  unmappedActiveDemoGroupIds,
} from "./refresh";
import { coordinatorConversationLabelUpdate } from "./missive-labels";

test("refresh self-links active demo groups that have no Missive conversation id", async () => {
  const missing = unmappedActiveDemoGroupIds({
    groups: [
      { groupId: "grp-live", internal: false, bookingId: "book-1" },
      { groupId: "grp-item", internal: false, bookingId: null },
      { groupId: "grp-mapped", internal: false, bookingId: "book-1" },
      { groupId: "grp-internal", internal: true, bookingId: "book-1" },
      { groupId: "grp-old", internal: false, bookingId: "book-old" },
    ],
    liveBookingIds: new Set(["book-1"]),
    itemGroupIds: new Set(["grp-item"]),
    mappedConversationIds: new Map([
      ["grp-mapped", "conv-existing"],
      ["grp-live", null],
    ]),
  });
  assert.deepEqual(missing, ["grp-live", "grp-item"]);

  const saved: Array<{ groupId: string; conversationId: string }> = [];
  const discovered: string[] = [];
  const linked = await linkMissingDemoConversations(missing, {
    async handles(groupId) {
      return new Set([`sb-msg:${groupId}`]);
    },
    async discover(groupId, handles) {
      discovered.push(`${groupId}:${[...handles].join(",")}`);
      if (groupId === "grp-item") return null;
      return `conv-${groupId}`;
    },
    async save(groupId, conversationId) {
      saved.push({ groupId, conversationId });
    },
  });
  assert.deepEqual(discovered, ["grp-live:sb-msg:grp-live", "grp-item:sb-msg:grp-item"]);
  assert.deepEqual(linked, [{ groupId: "grp-live", conversationId: "conv-grp-live" }]);
  assert.deepEqual(saved, linked);
});

test("refresh leaves a roster-only chat out of Demos through Tomorrow's Confirms → Today's Demos rollover", () => {
  const labels = {
    today: "lab-today",
    tomorrow: "lab-tomorrow",
    sameDay: "lab-resched",
    miaInbox: "lab-demos",
  };
  const before = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-23",
    today: "2026-12-22",
    nextDemoDay: "2026-12-23",
    hasOpenReschedule: false,
    labels,
  });
  assert.equal(before.add.includes("lab-tomorrow"), true);
  assert.equal(before.add.includes("lab-demos"), false);

  const after = coordinatorConversationLabelUpdate({
    demoDay: "2026-12-23",
    today: "2026-12-23",
    nextDemoDay: "2026-12-24",
    hasOpenReschedule: false,
    labels,
  });
  assert.equal(after.add.includes("lab-today"), true);
  assert.equal(after.add.includes("lab-demos"), false);
  assert.equal(after.remove.includes("lab-demos"), true);
});

test("refresh removes parent Demos once Today's / Tomorrow's / Same-Day are gone", () => {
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
  assert.equal(update.remove.includes("lab-demos"), true);
  assert.equal(update.add.includes("lab-demos"), false);
  assert.equal(update.remove.includes("lab-email"), false);
});

test("refresh parent Demos sync is a no-op when MISSIVE_LABEL_MIA_INBOX_ID is unset", () => {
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
  assert.deepEqual(update.add, ["lab-today"]);
  assert.equal(update.remove.includes("lab-demos"), false);
});
