import assert from "node:assert/strict";
import test from "node:test";
import { catchUpMissedTexts, catchupSince, type CatchupDeps } from "./bridge-catchup";
import { prepareHistory, previousTeamText } from "./text-routing";
import { bookingPhoneFilters } from "./keys";
import type { BridgeDeps } from "./sendblue-bridge";

const NOW = new Date("2026-12-29T16:00:00Z");

test("catch-up forwards oldest first, once, and only queues today's reschedules", async () => {
  const claimed = new Set<string>();
  const posted: string[] = [];
  const intents: string[] = [];
  const bridge: BridgeDeps = {
    enabled: () => true,
    now: () => NOW,
    route: async (_id, message) => message.is_outbound ? "context" : "request",
    isDemoLinked: async () => true,
    isUpcomingDemo: async () => true,
    db: {
      findOutboundByHandle: async () => null,
      findRecentOutboundByContent: async () => null,
      backfillOutboundHandle: async () => {},
      claimForwarded: async (h) => (claimed.has(h) ? "duplicate" : (claimed.add(h), "claimed")),
      releaseForwarded: async (h) => void claimed.delete(h),
      upsertConversation: async () => ({ missiveConversationId: "c1" }),
      saveConversationId: async () => {},
    },
    threadMeta: async () => ({ fromName: "Pat", subject: "Pat", labelIds: [] }),
    post: async (o) => (posted.push(o.externalId), { ok: true, status: 201, conversationId: "c1" }),
    onRescheduleIntent: async (_i, g) => void intents.push(g),
  };
  const msg = (h: string, g: string, at: string) => ({ message_handle: h, group_id: g, date_sent: at, content: "can we reschedule" });
  const deps: CatchupDeps = {
    now: () => NOW,
    listMessages: async () => [
      msg("new", "g2", "2026-12-29T15:00:00Z"),
      msg("old", "g1", "2026-12-28T15:00:00Z"),
      msg("int", "team", "2026-12-29T15:00:00Z"),
      { ...msg("out", "g1", "2026-12-29T15:00:00Z"), is_outbound: true },
    ],
    alreadyForwarded: async () => new Set(claimed),
    ensureGroup: async (m) => m.group_id === "team",
    bridge,
  };
  const since = new Date("2026-12-23T19:46:13Z");
  assert.equal((await catchUpMissedTexts(deps, { since })).forwarded, 2);
  assert.deepEqual(posted, ["old", "new"]);
  assert.deepEqual(intents, ["g2"]);
  assert.equal((await catchUpMissedTexts(deps, { since })).forwarded, 0);
});

test("catch-up forwards ordinary upcoming-demo chat once and still skips promo, internal, and unlinked texts", async () => {
  const claimed = new Set<string>();
  const posted: string[] = [];
  const intents: string[] = [];
  const bridge: BridgeDeps = {
    enabled: () => true,
    now: () => NOW,
    route: async () => null,
    isDemoLinked: async (id) => id === "demo",
    isUpcomingDemo: async (id) => id === "demo",
    db: {
      findOutboundByHandle: async () => null,
      findRecentOutboundByContent: async () => null,
      backfillOutboundHandle: async () => {},
      claimForwarded: async (h) => (claimed.has(h) ? "duplicate" : (claimed.add(h), "claimed")),
      releaseForwarded: async (h) => void claimed.delete(h),
      upsertConversation: async () => ({ missiveConversationId: "c1" }),
      saveConversationId: async () => {},
    },
    threadMeta: async () => ({ fromName: "Pat", subject: "Pat", labelIds: [] }),
    post: async (o) => (posted.push(o.externalId), { ok: true, status: 201, conversationId: "c1" }),
    onRescheduleIntent: async (_i, g) => void intents.push(g),
  };
  const promo = "Hey Jane, Matthew with Grassfed here. We're doing a New Year's special for a select group of Grassfed agents.";
  const msg = (h: string, g: string, content: string) => ({
    message_handle: h, group_id: g, date_sent: "2026-12-29T15:00:00Z", content,
  });
  const deps: CatchupDeps = {
    now: () => NOW,
    listMessages: async () => [
      msg("chat", "demo", "Thanks, see you then"),
      msg("promo", "demo", promo),
      msg("team", "team", "Thanks, see you then"),
      msg("other", "other", "Thanks, see you then"),
    ],
    alreadyForwarded: async () => new Set(claimed),
    ensureGroup: async (m) => m.group_id === "team",
    bridge,
  };
  const since = new Date("2026-12-28T00:00:00Z");
  const first = await catchUpMissedTexts(deps, { since });
  assert.equal(first.forwarded, 1);
  assert.equal(first.skipped, 3);
  assert.deepEqual(posted, ["chat"]);
  assert.deepEqual(intents, []);
  const second = await catchUpMissedTexts(deps, { since });
  assert.equal(second.forwarded, 0);
  assert.deepEqual(posted, ["chat"]);
});

test("catch-up is off by default", () => {
  assert.equal(catchupSince(NOW, {}), null);
  const env = { MISSIVE_CATCHUP_SINCE: "2026-12-23T19:46:13Z" };
  assert.equal(catchupSince(NOW, env)!.since.toISOString(), "2026-12-27T16:00:00.000Z");
  assert.equal(catchupSince(NOW, { ...env, MISSIVE_CATCHUP_BACKFILL: "true" })!.since.toISOString(), "2026-12-23T19:46:13.000Z");
});

test("phone filters match Calendly formatting", () => {
  assert.ok(bookingPhoneFilters("5551234567").some((f) => "+1 555-123-4567".includes(f.prospectPhone.contains)));
});

test("direct destinations need consistent one-to-one provider fields", () => {
  const phone = "+12025550100";
  const line = "+12025550110";
  const m = { message_type: "message", sendblue_number: line, number: phone, is_outbound: false };
  const { direct, history } = prepareHistory([
    { ...m, group_id: "" },
    { ...m, from_number: line, to_number: phone, is_outbound: true },
    { ...m, message_type: "group" },
    { ...m, to_number: "+12025550112" },
    { ...m, from_number: "+12025550113" },
    { ...m, participants: [line, phone, "+12025550114"] },
    { ...m, group_id: "dm:forged" },
  ]);
  assert.equal(history.length, 2);
  assert.equal(history[0].group_id, history[1].group_id);
  assert.deepEqual([...direct.values()], [{ phone, line }]);
});

test("provider group IDs stay distinct from direct destinations even with missing or conflicting types", () => {
  const m = { sendblue_number: "+12025550110", number: "+12025550100", is_outbound: false };
  const { direct, history } = prepareHistory([
    { ...m, group_id: "group1", message_type: "group" },
    { ...m, group_id: "legacy" },
    { ...m, group_id: "group2", message_type: "message" },
    { ...m, group_id: "", message_type: "group" },
    { ...m, group_id: "dm:forged", message_type: "group" },
    { ...m, group_id: " " },
    { ...m, group_id: "group3", message_type: "unknown" },
  ]);
  assert.deepEqual(history.map(m => m.group_id), ["group1", "legacy"]);
  assert.equal(direct.size, 0);
});

test("a short reply inherits only the last same-day team text on its own route", () => {
  const question = { group_id: "dm:one", is_outbound: true, content: "Can we reschedule?",
    date_sent: "2026-12-29T15:00:00Z" };
  const current = { group_id: "dm:one", date_sent: "2026-12-29T15:30:00Z", content: "Yes" };
  const other = { ...question, group_id: "dm:two", content: "Interested?", date_sent: "2026-12-29T15:15:00Z" };
  const answered = { ...current, is_outbound: false, date_sent: other.date_sent };
  const promo = { ...other, group_id: "dm:one", content: "New Year promo" };
  assert.equal(previousTeamText([current, other, question], current, NOW), question.content);
  assert.equal(previousTeamText([promo, question], current, NOW), promo.content);
  assert.equal(previousTeamText([answered, question], current, NOW), "");
  assert.equal(previousTeamText([{ ...question, status: "ERROR" }], current, NOW), "");
  assert.equal(previousTeamText([{ ...question, date_sent: "2026-12-29T04:59:59Z" }], current, NOW), "");
  assert.equal(previousTeamText([{ ...question, date_sent: "2026-12-29T15:31:00Z" }], current, NOW), "");
});
