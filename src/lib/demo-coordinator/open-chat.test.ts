import assert from "node:assert/strict";
import test from "node:test";
import { resolveOpenChat, resolveSidebarGroupLookup, type OpenChatDeps } from "./open-chat";

function deps(over: Partial<OpenChatDeps> = {}): OpenChatDeps & {
  created: number;
  saved: Array<{ groupId: string; conversationId: string }>;
  renamed: Array<{ id: string; subject: string }>;
} {
  const state = {
    created: 0,
    saved: [] as Array<{ groupId: string; conversationId: string }>,
    renamed: [] as Array<{ id: string; subject: string }>,
  };
  const base: OpenChatDeps = {
    enabled: () => true,
    findGroup: async () => ({ groupId: "grp1" }),
    findMappedConversation: async () => null,
    knownHandles: async () => new Set(["h1"]),
    discover: async () => null,
    leadMeta: async () => ({ leadName: "John Smith", subject: "John Smith · Demo" }),
    createConversation: async () => {
      state.created += 1;
      return { ok: true, conversationId: "conv-new" };
    },
    saveMapping: async (groupId, conversationId) => {
      state.saved.push({ groupId, conversationId });
    },
    renameConversation: async (id, subject) => {
      state.renamed.push({ id, subject });
    },
  };
  return Object.assign(state, base, over);
}

test("returns the stored mapping without creating a conversation", async () => {
  const d = deps({ findMappedConversation: async () => "conv-mapped" });
  const r = await resolveOpenChat({ groupId: "grp1" }, d);
  assert.equal(r.found, true);
  assert.equal(r.conversationId, "conv-mapped");
  assert.equal(d.created, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(d.renamed, [{ id: "conv-mapped", subject: "John Smith · Demo" }]);
});

test("a saved Missive mapping can open even when the SendblueGroup row is missing", () => {
  assert.deepEqual(
    resolveSidebarGroupLookup({
      groupId: "grp-mapped",
      group: null,
      mappedConversationId: "conv-1",
    }),
    { groupId: "grp-mapped" }
  );
  assert.deepEqual(
    resolveSidebarGroupLookup({
      groupId: "grp-missing",
      group: null,
      mappedConversationId: null,
    }),
    { reason: "no_sendblue_group" }
  );
  assert.deepEqual(
    resolveSidebarGroupLookup({
      groupId: "grp-internal",
      group: { groupId: "grp-internal", internal: true },
      mappedConversationId: "conv-internal",
    }),
    { reason: "internal_group" }
  );
});

test("internal groups and missing SendBlue rows are not treated as valid groups", async () => {
  const internal = deps({ findGroup: async () => ({ reason: "internal_group" }) });
  assert.deepEqual(await resolveOpenChat({ groupId: "grp-internal" }, internal), {
    found: false,
    reason: "internal_group",
  });
  const missing = deps({ findGroup: async () => ({ reason: "no_sendblue_group" }) });
  assert.equal((await resolveOpenChat({ groupId: "missing" }, missing)).reason, "no_sendblue_group");
});

test("discovers an unmapped conversation and persists it", async () => {
  const d = deps({ discover: async () => "conv-found" });
  const r = await resolveOpenChat({ groupId: "grp1" }, d);
  assert.equal(r.conversationId, "conv-found");
  assert.deepEqual(d.saved, [{ groupId: "grp1", conversationId: "conv-found" }]);
  assert.equal(d.created, 0);
});

test("creates the Missive conversation on demand when none exists yet", async () => {
  const d = deps();
  const r = await resolveOpenChat({ groupId: "grp1" }, d);
  assert.equal(r.found, true);
  assert.equal(r.created, true);
  assert.equal(r.conversationId, "conv-new");
  assert.equal(d.created, 1);
  assert.equal(r.subject, "John Smith · Demo");
});

test("no SendBlue group is a clear fallback, never a create", async () => {
  const d = deps({ findGroup: async () => null });
  const r = await resolveOpenChat({ bookingId: "b1" }, d);
  assert.deepEqual(r, { found: false, reason: "no_sendblue_group" });
  assert.equal(d.created, 0);
});

test("bridge disabled fails closed", async () => {
  const d = deps({ enabled: () => false });
  const r = await resolveOpenChat({ groupId: "grp1" }, d);
  assert.equal(r.reason, "bridge_disabled");
});
