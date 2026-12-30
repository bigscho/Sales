import assert from "node:assert/strict";
import test from "node:test";
import { catchUpMissedTexts, catchupSince, type CatchupDeps } from "./bridge-catchup";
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

test("catch-up is off by default", () => {
  assert.equal(catchupSince(NOW, {}), null);
  const env = { MISSIVE_CATCHUP_SINCE: "2026-12-23T19:46:13Z" };
  assert.equal(catchupSince(NOW, env)!.since.toISOString(), "2026-12-27T16:00:00.000Z");
  assert.equal(catchupSince(NOW, { ...env, MISSIVE_CATCHUP_BACKFILL: "true" })!.since.toISOString(), "2026-12-23T19:46:13.000Z");
});

test("phone filters match Calendly formatting", () => {
  assert.ok(bookingPhoneFilters("5551234567").some((f) => "+1 555-123-4567".includes(f.prospectPhone.contains)));
});
