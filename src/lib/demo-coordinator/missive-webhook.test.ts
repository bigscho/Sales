import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "crypto";
import {
  processMissiveOutgoing,
  verifyMissiveSignature,
  type MissiveWebhookDeps,
} from "./missive-webhook";

const SECRET = "whsec-test";

function sign(rawBody: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

// === Signature (fail closed) ===

test("valid signature verifies; both prefixed and bare digests accepted", () => {
  const raw = JSON.stringify({ a: 1 });
  assert.equal(verifyMissiveSignature(raw, sign(raw), SECRET), true);
  assert.equal(verifyMissiveSignature(raw, sign(raw).slice("sha256=".length), SECRET), true);
});

test("bad signature, missing header, unset secret, and length mismatch all fail without throwing", () => {
  const raw = JSON.stringify({ a: 1 });
  assert.equal(verifyMissiveSignature(raw, sign(raw, "other"), SECRET), false);
  assert.equal(verifyMissiveSignature(raw, null, SECRET), false);
  assert.equal(verifyMissiveSignature(raw, sign(raw), undefined), false);
  assert.equal(verifyMissiveSignature(raw, "sha256=short", SECRET), false);
  assert.equal(verifyMissiveSignature(raw, "x", SECRET), false);
});

// === Processor harness ===

interface OutboundRow {
  messageId: string;
  groupId: string;
  status: string;
  failureReason: string | null;
  sendblueMessageHandle: string | null;
  contentHash: string | null;
}

interface Harness {
  deps: MissiveWebhookDeps;
  rows: Map<string, OutboundRow>;
  sends: Array<{ groupId: string; content: string }>;
  forwardedOutbound: Array<{ handle: string; groupId: string }>;
  conversationMap: Map<string, string>; // missiveConversationId -> groupId
  groups: Map<string, { internal: boolean; prospectPhone: string | null }>;
  optedOut: Set<string>; // groupIds
  handleToGroup: Map<string, string>;
  scanMessages: Array<{ external_id?: string | null; references?: string[] | null }>;
  sendResult: { status: string; messageHandle?: string; dryRun: boolean };
  sendThrows: boolean;
}

function harness(): Harness {
  const h: Harness = {
    rows: new Map(),
    sends: [],
    forwardedOutbound: [],
    conversationMap: new Map(),
    groups: new Map([["grp1", { internal: false, prospectPhone: "+14258706396" }]]),
    optedOut: new Set(),
    handleToGroup: new Map(),
    scanMessages: [],
    sendResult: { status: "sent", messageHandle: "sb-h-1", dryRun: false },
    sendThrows: false,
    deps: null as unknown as MissiveWebhookDeps,
  };
  h.deps = {
    db: {
      async claimOutbound(messageId, hash) {
        if (h.rows.has(messageId)) return "duplicate";
        h.rows.set(messageId, {
          messageId,
          groupId: "resolving",
          status: "pending",
          failureReason: null,
          sendblueMessageHandle: null,
          contentHash: hash,
        });
        return "claimed";
      },
      async updateOutbound(messageId, data) {
        const row = h.rows.get(messageId);
        if (!row) throw new Error("missing row");
        Object.assign(row, data);
      },
      async findGroupByConversation(conversationId) {
        return h.conversationMap.get(conversationId) ?? null;
      },
      async getGroup(groupId) {
        return h.groups.get(groupId) ?? null;
      },
      async saveConversationId(groupId, conversationId) {
        h.conversationMap.set(conversationId, groupId);
      },
      async groupsForForwardedHandles(handles) {
        return handles.flatMap(handle => h.handleToGroup.get(handle) ?? []);
      },
      async registerForwardedOutbound(handle, groupId) {
        h.forwardedOutbound.push({ handle, groupId });
      },
    },
    async isOptedOut(_phone, groupId) {
      return h.optedOut.has(groupId);
    },
    async sendGroupMessage(opts) {
      if (h.sendThrows) throw new Error("sendblue 500");
      h.sends.push(opts);
      return h.sendResult;
    },
    async fetchConversationMessages() {
      return h.scanMessages;
    },
  };
  return h;
}

const payload = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    message: {
      id: "msg-1",
      body: "<p>On my way — see you at 2!</p>",
      references: ["sb-group:grp1"],
      ...((over.message as object) || {}),
    },
    conversation: { id: "conv-1", ...((over.conversation as object) || {}) },
    ...over,
  });

test("happy path: resolves group via references, sends, stores handle, pre-registers echo", async () => {
  const h = harness();
  const r = await processMissiveOutgoing(payload(), h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: true, dryRun: false } });
  assert.deepEqual(h.sends, [{ groupId: "grp1", content: "On my way — see you at 2!" }]);
  const row = h.rows.get("msg-1")!;
  assert.equal(row.status, "sent");
  assert.equal(row.sendblueMessageHandle, "sb-h-1");
  assert.deepEqual(h.forwardedOutbound, [{ handle: "sb-h-1", groupId: "grp1" }]);
  // Mapping learned for next time.
  assert.equal(h.conversationMap.get("conv-1"), "grp1");
});

test("claim-first idempotency: same message.id sequentially → one send", async () => {
  const h = harness();
  await processMissiveOutgoing(payload(), h.deps);
  const r2 = await processMissiveOutgoing(payload(), h.deps);
  assert.deepEqual(r2, { status: 200, body: { duplicate: true } });
  assert.equal(h.sends.length, 1);
});

test("claim-first idempotency: concurrent deliveries → exactly one send", async () => {
  const h = harness();
  // Simulated P2002: the Map-based claim is synchronous-atomic per event loop
  // tick, mirroring the DB unique constraint.
  const [r1, r2, r3] = await Promise.all([
    processMissiveOutgoing(payload(), h.deps),
    processMissiveOutgoing(payload(), h.deps),
    processMissiveOutgoing(payload(), h.deps),
  ]);
  const sent = [r1, r2, r3].filter((r) => (r.body as { sent?: boolean }).sent === true);
  const dupes = [r1, r2, r3].filter((r) => (r.body as { duplicate?: boolean }).duplicate === true);
  assert.equal(sent.length, 1);
  assert.equal(dupes.length, 2);
  assert.equal(h.sends.length, 1);
});

test("opted-out prospect: sendGroupMessage never called, row failed, still 200", async () => {
  const h = harness();
  h.optedOut.add("grp1");
  const r = await processMissiveOutgoing(payload(), h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: false, reason: "opted_out" } });
  assert.equal(h.sends.length, 0);
  const row = h.rows.get("msg-1")!;
  assert.equal(row.status, "failed");
  assert.equal(row.failureReason, "opted_out");
});

test("internal coaching group reply is refused", async () => {
  const h = harness();
  h.groups.set("grp-internal", { internal: true, prospectPhone: null });
  const raw = payload({ message: { id: "msg-2", references: ["sb-group:grp-internal"], body: "x" } });
  const r = await processMissiveOutgoing(raw, h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: false, reason: "internal_group" } });
  assert.equal(h.sends.length, 0);
  assert.equal(h.rows.get("msg-2")!.failureReason, "internal_group");
});

test("unresolvable conversation → failed no_group row, 200, never deleted", async () => {
  const h = harness();
  const raw = payload({
    message: { id: "msg-3", references: [], body: "hello" },
    conversation: { id: "conv-unknown" },
  });
  const r = await processMissiveOutgoing(raw, h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: false, reason: "no_group" } });
  const row = h.rows.get("msg-3")!;
  assert.equal(row.status, "failed");
  assert.equal(row.failureReason, "no_group");
  // Retry of the same message id is a duplicate — the failed row is never freed.
  const r2 = await processMissiveOutgoing(raw, h.deps);
  assert.deepEqual(r2, { status: 200, body: { duplicate: true } });
});

test("merged conversation resolves by scanning messages for known sb-msg handles", async () => {
  const h = harness();
  h.handleToGroup.set("old-handle", "grp1");
  h.scanMessages = [{ external_id: "sb-msg:old-handle" }];
  const raw = payload({
    message: { id: "msg-4", references: [], body: "hi" },
    conversation: { id: "conv-merged" },
  });
  const r = await processMissiveOutgoing(raw, h.deps);
  assert.equal((r.body as { sent?: boolean }).sent, true);
  assert.equal(h.conversationMap.get("conv-merged"), "grp1");
});

test("sanitization: tags stripped, entities decoded, whitespace collapsed", async () => {
  const h = harness();
  const raw = payload({
    message: {
      id: "msg-5",
      references: ["sb-group:grp1"],
      body: "Hi&nbsp;Daysi,<br><br>We&#39;re set &amp; ready &lt;3<br><div>— Coordinator</div>",
    },
  });
  await processMissiveOutgoing(raw, h.deps);
  assert.equal(h.sends[0].content, "Hi Daysi,\n\nWe're set & ready <3\n— Coordinator");
});

test("SendBlue error → failed row with sendblue_error, 200", async () => {
  const h = harness();
  h.sendThrows = true;
  const r = await processMissiveOutgoing(payload(), h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: false, reason: "sendblue_error" } });
  assert.equal(h.rows.get("msg-1")!.failureReason, "sendblue_error");
});

test("dry-run send records dry_run status (and does not pre-register an echo)", async () => {
  const h = harness();
  h.sendResult = { status: "dry_run", messageHandle: "dry_123", dryRun: true };
  const r = await processMissiveOutgoing(payload(), h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: false, dryRun: true } });
  assert.equal(h.rows.get("msg-1")!.status, "dry_run");
  assert.equal(h.forwardedOutbound.length, 0);
});

test("bad payload shapes are acknowledged and ignored", async () => {
  const h = harness();
  for (const raw of [
    "not json",
    JSON.stringify({}),
    JSON.stringify({ message: { id: 5 }, conversation: { id: "c" } }),
    JSON.stringify({ message: { id: "m" }, conversation: {} }),
  ]) {
    const r = await processMissiveOutgoing(raw, h.deps);
    assert.deepEqual(r, { status: 200, body: { ignored: "bad_payload" } });
  }
  assert.equal(h.sends.length, 0);
});

test("oversized body → 413", async () => {
  const h = harness();
  const r = await processMissiveOutgoing("x".repeat(257 * 1024), h.deps);
  assert.equal(r.status, 413);
});

test("empty body after sanitize → failed row, no send", async () => {
  const h = harness();
  const raw = payload({ message: { id: "msg-6", references: ["sb-group:grp1"], body: "<p>  </p>" } });
  const r = await processMissiveOutgoing(raw, h.deps);
  assert.deepEqual(r, { status: 200, body: { sent: false, reason: "empty_body" } });
  assert.equal(h.sends.length, 0);
});

test("conflicting group and direct destinations never send a reply", async () => {
  for (const source of ["database", "payload", "history"]) {
    const h = harness();
    h.groups.set("dm:test", { internal: false, prospectPhone: "+12025550123" });
    if (source === "database") h.deps.db.findGroupByConversation = async () => false;
    if (source === "payload") h.conversationMap.set("conv-1", "dm:test");
    h.scanMessages = [{ references: ["sb-group:dm:test"] }, { references: ["sb-group:grp1"] }];
    const body = source === "history" ? payload({ message: { id: "m", body: "hi", references: [] } }) : payload();
    const result = await processMissiveOutgoing(body, h.deps);
    assert.deepEqual(result.body, { sent: false, reason: "no_group" });
    assert.equal(h.sends.length, 0);
  }
});

test("a stored mapping cannot override a different forwarded destination in a merged thread", async () => {
  const h = harness();
  h.conversationMap.set("conv-1", "grp1");
  h.scanMessages = [{ external_id: "sb-msg:from-dm" }];
  h.handleToGroup.set("from-dm", "dm:other");
  assert.equal((await processMissiveOutgoing(payload(), h.deps)).body.reason, "no_group");
  assert.equal(h.sends.length, 0);
});

test("direct replies need a forwarded message on the same route and respect STOP", async () => {
  for (const scenario of ["reference-only", "opted-out", "verified"]) {
    const h = harness();
    const id = "dm:line-and-prospect";
    h.groups.set(id, { internal: false, prospectPhone: "+12025550123" });
    h.scanMessages = [{ external_id: "sb-msg:inbound", references: ["sb-group:" + id] }];
    if (scenario !== "reference-only") h.handleToGroup.set("inbound", id);
    if (scenario === "opted-out") h.optedOut.add(id);
    const raw = payload({ message: { id: "reply", body: "Hello", references: ["sb-group:" + id] } });
    const result = await processMissiveOutgoing(raw, h.deps);
    if (scenario === "verified") assert.deepEqual(h.sends, [{ groupId: id, content: "Hello" }]);
    else {
      assert.equal(h.sends.length, 0);
      assert.equal(result.body.reason, scenario === "opted-out" ? "opted_out" : "no_group");
    }
  }
});

test("provider failures in an HTTP success response never appear as sent", async () => {
  const h = harness();
  h.sendResult = { status: "ERROR", dryRun: false };
  const result = await processMissiveOutgoing(payload(), h.deps);
  assert.equal(result.body.sent, false);
  assert.equal(h.rows.get("msg-1")?.status, "failed");
  assert.equal(h.forwardedOutbound.length, 0);
});
