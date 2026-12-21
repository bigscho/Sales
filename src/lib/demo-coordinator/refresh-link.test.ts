import assert from "node:assert/strict";
import test from "node:test";
import {
  linkMissingDemoConversations,
  unmappedActiveDemoGroupIds,
} from "./refresh";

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
