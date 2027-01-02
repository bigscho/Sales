import assert from "node:assert/strict";
import test from "node:test";
import {
  bridgeGroupRef,
  processSendblueForMissive,
  ECHO_WINDOW_MS,
  type BridgeDeps,
  type SendbluePayloadLike,
} from "./sendblue-bridge";
import { contentHash } from "./text";
import { detectRescheduleIntent } from "./intent";
import { textRoute } from "./text-routing";

const NOW = new Date("2026-12-21T15:00:00.000Z");

interface Harness {
  deps: BridgeDeps;
  forwarded: Map<string, { groupId: string; direction: string }>;
  outboundByHandle: Map<string, { id: string; sendblueMessageHandle: string | null }>;
  outboundByContent: Array<{
    id: string;
    groupId: string;
    hash: string;
    createdAt: Date;
    sendblueMessageHandle: string | null;
  }>;
  posts: Array<Parameters<BridgeDeps["post"]>[0]>;
  intents: Array<{ intent: string; groupId: string; conversationId: string | null }>;
  backfills: Array<{ id: string; handle: string }>;
  postResult: { ok: boolean; status: number; conversationId: string | null };
  enabled: boolean;
  demoLinked: boolean;
  upcomingDemo: boolean;
  conversationId: string | null;
}

function harness(over: Partial<Pick<Harness, "enabled" | "conversationId">> = {}): Harness {
  const h: Harness = {
    forwarded: new Map(),
    outboundByHandle: new Map(),
    outboundByContent: [],
    posts: [],
    intents: [],
    backfills: [],
    postResult: { ok: true, status: 201, conversationId: null },
    enabled: over.enabled ?? true,
    demoLinked: true,
    upcomingDemo: true,
    conversationId: over.conversationId ?? null,
    deps: null as unknown as BridgeDeps,
  };
  h.deps = {
    enabled: () => h.enabled,
    now: () => NOW,
    route: async (_id, message) => message.is_outbound ? "context" : detectRescheduleIntent(String(message.content)) ? "request" : "reply",
    isDemoLinked: async () => h.demoLinked,
    isUpcomingDemo: async () => h.upcomingDemo,
    db: {
      async findOutboundByHandle(handle) {
        return h.outboundByHandle.get(handle) ?? null;
      },
      async findRecentOutboundByContent(groupId, hash, since) {
        return (
          h.outboundByContent.find(
            (o) => o.groupId === groupId && o.hash === hash && o.createdAt >= since
          ) ?? null
        );
      },
      async backfillOutboundHandle(id, handle) {
        h.backfills.push({ id, handle });
        const row = h.outboundByContent.find((o) => o.id === id);
        if (row) row.sendblueMessageHandle = handle;
      },
      async claimForwarded(handle, groupId, direction) {
        if (h.forwarded.has(handle)) return "duplicate";
        h.forwarded.set(handle, { groupId, direction });
        return "claimed";
      },
      async releaseForwarded(handle) {
        h.forwarded.delete(handle);
      },
      async upsertConversation() {
        return { missiveConversationId: h.conversationId };
      },
      async saveConversationId(_groupId, conversationId) {
        h.conversationId = conversationId;
      },
    },
    async threadMeta() {
      return {
        fromName: "Daysi Quiles",
        prospectPhone: "+14258706396",
        closerName: "Colin",
        subject: "Daysi Quiles · Demo",
        labelIds: ["lab-today"],
      };
    },
    async post(opts) {
      h.posts.push(opts);
      if (!h.postResult.ok) throw new Error(`missive_post_${h.postResult.status}`);
      return { ok: true, status: h.postResult.status, conversationId: h.postResult.conversationId };
    },
    async onRescheduleIntent(intent, groupId, conversationId) {
      h.intents.push({ intent, groupId, conversationId });
    },
  };
  return h;
}

const inbound = (over: Partial<SendbluePayloadLike> = {}): SendbluePayloadLike => ({
  group_id: "grp1",
  from_number: "+14258706396",
  is_outbound: false,
  content: "hey there",
  message_handle: "h-1",
  status: "RECEIVED",
  date_sent: "2026-12-21T14:59:00.000Z",
  ...over,
});

test("kill switch: disabled bridge does nothing", async () => {
  const h = harness({ enabled: false });
  const r = await processSendblueForMissive(inbound(), { internal: false }, h.deps);
  assert.equal(r.action, "disabled");
  assert.equal(h.posts.length, 0);
});

test("dropped texts log a group ref and reason, never the body or a phone", async () => {
  const lines: string[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  try {
    const h = harness();
    h.demoLinked = false;
    const secret = "Please call me at 415-555-0199 about the listing";
    const r = await processSendblueForMissive(
      inbound({ group_id: "sb_group_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", content: secret, from_number: "+14155550199" }),
      { internal: false },
      h.deps
    );
    assert.equal(r.action, "not_demo_skipped");
    assert.equal(bridgeGroupRef("+14155550199"), "other");
    assert.equal(bridgeGroupRef("dm:abcdef12"), "dm:abcdef12");
    const joined = lines.join("\n");
    assert.match(joined, /missive bridge skip/);
    assert.match(joined, /sb_group_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/);
    assert.match(joined, /not_demo_linked/);
    assert.equal(joined.includes(secret), false);
    assert.equal(joined.includes("415-555-0199"), false);
    assert.equal(joined.includes("+14155550199"), false);

    h.demoLinked = true;
    h.upcomingDemo = false;
    h.deps.route = async () => null;
    lines.length = 0;
    const routed = await processSendblueForMissive(
      inbound({ group_id: "sb_group_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", content: secret }),
      { internal: false },
      h.deps
    );
    assert.equal(routed.action, "not_demo_skipped");
    assert.match(lines.join("\n"), /route_skipped/);
    assert.equal(lines.join("\n").includes(secret), false);
  } finally {
    console.info = original;
  }
});

test("non-demo groups are not forwarded even when they are not internal coaching chats", async () => {
  const h = harness();
  h.demoLinked = false;
  const r = await processSendblueForMissive(
    inbound({ content: "Please pause the campaign" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "not_demo_skipped");
  assert.equal(h.posts.length, 0);
  assert.equal(h.forwarded.size, 0);
});

test("brand-new internal coaching group is never forwarded on its first message", async () => {
  const h = harness();
  h.demoLinked = false;
  const r = await processSendblueForMissive(inbound(), { internal: true }, h.deps);
  assert.equal(r.action, "internal_skipped");
  assert.equal(h.posts.length, 0);
  assert.equal(h.forwarded.size, 0);
});

test("empty content with no media is skipped", async () => {
  const h = harness();
  const r = await processSendblueForMissive(
    inbound({ content: "   ", media_url: null }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "empty_skipped");
});

test("non-string content (number payload quirk) does not throw", async () => {
  const h = harness();
  const r = await processSendblueForMissive(
    inbound({ content: 42 as unknown as string, media_url: "https://x.co/v.mov" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
});

test("outbound ERROR status is not forwarded as delivered", async () => {
  const h = harness();
  const r = await processSendblueForMissive(
    inbound({ is_outbound: true, status: "ERROR" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "outbound_error_skipped");
});

test("echo guard: outbound matching a stored sendblueMessageHandle is skipped", async () => {
  const h = harness();
  h.outboundByHandle.set("sb-handle-9", { id: "o1", sendblueMessageHandle: "sb-handle-9" });
  const r = await processSendblueForMissive(
    inbound({ is_outbound: true, message_handle: "sb-handle-9", content: "our reply" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "echo_skipped");
  assert.equal(h.posts.length, 0);
});

test("race-window echo: same group+contentHash within 2 min skips and backfills the handle", async () => {
  const h = harness();
  h.outboundByContent.push({
    id: "o2",
    groupId: "grp1",
    hash: contentHash("Our Reply"),
    createdAt: new Date(NOW.getTime() - 30_000),
    sendblueMessageHandle: null,
  });
  const r = await processSendblueForMissive(
    inbound({ is_outbound: true, message_handle: "sb-late-handle", content: "our  reply" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "echo_skipped");
  assert.deepEqual(h.backfills, [{ id: "o2", handle: "sb-late-handle" }]);
});

test("a genuine later setter text with different content is forwarded", async () => {
  const h = harness();
  h.outboundByContent.push({
    id: "o2",
    groupId: "grp1",
    hash: contentHash("our reply"),
    createdAt: new Date(NOW.getTime() - 30_000),
    sendblueMessageHandle: null,
  });
  const r = await processSendblueForMissive(
    inbound({ is_outbound: true, message_handle: "sb-x", content: "totally different text" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
});

test("an echo outside the 2-minute window forwards (it is a real repeat text)", async () => {
  const h = harness();
  h.outboundByContent.push({
    id: "o3",
    groupId: "grp1",
    hash: contentHash("our reply"),
    createdAt: new Date(NOW.getTime() - ECHO_WINDOW_MS - 1000),
    sendblueMessageHandle: null,
  });
  const r = await processSendblueForMissive(
    inbound({ is_outbound: true, message_handle: "sb-y", content: "our reply" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
});

test("same message_handle delivered twice forwards once", async () => {
  const h = harness();
  const r1 = await processSendblueForMissive(inbound(), { internal: false }, h.deps);
  const r2 = await processSendblueForMissive(
    inbound({ content: "hey there" }),
    { internal: false },
    h.deps
  );
  assert.equal(r1.action, "forwarded");
  assert.equal(r2.action, "duplicate");
  assert.equal(h.posts.length, 1);
});

test("missing message_handle uses the deterministic fallback for dedupe", async () => {
  const h = harness();
  const msg = inbound({ message_handle: null });
  const r1 = await processSendblueForMissive(msg, { internal: false }, h.deps);
  const r2 = await processSendblueForMissive(msg, { internal: false }, h.deps);
  assert.equal(r1.action, "forwarded");
  assert.equal(r2.action, "duplicate");
});

test("failed Missive POST releases the handle so a retry succeeds", async () => {
  const h = harness();
  h.postResult = { ok: false, status: 500, conversationId: null };
  const r1 = await processSendblueForMissive(inbound(), { internal: false }, h.deps);
  assert.equal(r1.action, "post_failed");
  assert.equal(h.forwarded.size, 0); // released
  h.postResult = { ok: true, status: 201, conversationId: null };
  const r2 = await processSendblueForMissive(inbound(), { internal: false }, h.deps);
  assert.equal(r2.action, "forwarded");
});

test("ordinary inbound chat on an upcoming non-client demo forwards as context", async () => {
  const h = harness({ conversationId: "conv-chat" });
  const routes: string[] = [];
  h.deps.route = async () => null;
  h.deps.db.upsertConversation = async (_id, route) => {
    routes.push(route);
    return { missiveConversationId: h.conversationId };
  };
  const r = await processSendblueForMissive(
    inbound({ content: "Thanks, see you then" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
  assert.equal(r.intent, null);
  assert.deepEqual(routes, ["context"]);
  assert.equal(h.intents.length, 0);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].addSharedLabels?.includes("requests") ?? false, false);
});

test("a classified reschedule still opens the queue after ordinary chat is kept", async () => {
  const h = harness({ conversationId: "conv-req" });
  h.deps.route = async () => "request";
  const r = await processSendblueForMissive(
    inbound({ content: "can we reschedule to Friday?" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
  assert.equal(r.intent, "reschedule");
  assert.equal(h.intents.length, 1);
});

test("promo, reactions, and outbound stay out when the router returns nothing", async () => {
  const promo = "Hey Jane, Matthew with Grassfed here. We're doing a New Year's special for a select group of Grassfed agents.";
  for (const msg of [
    inbound({ content: promo, message_handle: "promo" }),
    inbound({ content: "Loved that", is_reaction: true, message_handle: "react" }),
    inbound({ content: "Thanks", is_outbound: true, message_handle: "out" }),
  ]) {
    const h = harness();
    h.deps.route = async () => null;
    const r = await processSendblueForMissive(msg, { internal: false }, h.deps);
    assert.notEqual(r.action, "forwarded");
    assert.equal(h.posts.length, 0);
  }
});

test("inbound reschedule keyword triggers the intent hook", async () => {
  const h = harness({ conversationId: "conv-1" });
  const r = await processSendblueForMissive(
    inbound({ content: "can we reschedule to Friday?" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
  assert.equal(r.intent, "reschedule");
  assert.deepEqual(h.intents, [{ intent: "reschedule", groupId: "grp1", conversationId: "conv-1" }]);
});

test("reactions forward as text but never trigger reschedule intent", async () => {
  const h = harness();
  const r = await processSendblueForMissive(
    inbound({ is_reaction: true, content: 'Loved "can we reschedule to Friday?"' }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
  assert.equal(r.intent, null);
  assert.equal(h.intents.length, 0);
  assert.equal(h.posts.length, 1);
});

test("outbound messages never trigger reschedule intent", async () => {
  const h = harness();
  const r = await processSendblueForMissive(
    inbound({ is_outbound: true, content: "want to reschedule?", message_handle: "sb-out" }),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "forwarded");
  assert.equal(h.intents.length, 0);
});

test("returned conversation id is persisted; known id passed through on post", async () => {
  const h = harness();
  h.postResult = { ok: true, status: 201, conversationId: "conv-new" };
  await processSendblueForMissive(inbound(), { internal: false }, h.deps);
  assert.equal(h.conversationId, "conv-new");

  // Second message includes the stored conversation id and no day labels.
  h.postResult = { ok: true, status: 201, conversationId: null };
  await processSendblueForMissive(inbound({ message_handle: "h-2" }), { internal: false }, h.deps);
  assert.equal(h.posts[1].conversationId, "conv-new");
  assert.equal(h.posts[1].addSharedLabels, undefined);
  // First message (new thread) carried day labels.
  assert.deepEqual(h.posts[0].addSharedLabels, ["lab-today"]);
});

test("message body is HTML-escaped with media link", async () => {
  const h = harness();
  await processSendblueForMissive(
    inbound({ content: "a <b> & c", media_url: "https://cdn.x/v.mov" }),
    { internal: false },
    h.deps
  );
  assert.equal(
    h.posts[0].bodyHtml,
    'a &lt;b&gt; &amp; c<br><a href="https://cdn.x/v.mov">Media attachment</a>'
  );
  assert.equal(h.posts[0].externalId, "h-1");
  assert.equal(h.posts[0].outbound, false);
  assert.equal(h.posts[0].fromName, "Daysi Quiles");
});

test("inbound sender and subject use the lead name, never a raw phone", async () => {
  const h = harness();
  h.deps.threadMeta = async () => ({
    fromName: null,
    prospectPhone: "+14258706396",
    subject: null,
    labelIds: [],
  });
  await processSendblueForMissive(inbound(), { internal: false }, h.deps);
  assert.equal(h.posts[0].fromName, "Prospect");
  assert.equal(h.posts[0].conversationSubject, "SendBlue demo thread");

  const named = harness();
  await processSendblueForMissive(inbound({ message_handle: "h-name" }), { internal: false }, named.deps);
  assert.equal(named.posts[0].fromName, "Daysi Quiles");
  assert.equal(named.posts[0].conversationSubject, "Daysi Quiles · Demo");
});

test("inbound text from a Grassfed team number is not labeled with the prospect name", async () => {
  const team = harness();
  await processSendblueForMissive(
    inbound({ from_number: "+12109192134", message_handle: "h-team" }),
    { internal: false },
    team.deps
  );
  assert.equal(team.posts[0].fromName, "Grassfed Team");
  assert.notEqual(team.posts[0].fromName, "Daysi Quiles");

  const prospect = harness();
  await processSendblueForMissive(
    inbound({ from_number: "+14258706396", message_handle: "h-prospect" }),
    { internal: false },
    prospect.deps
  );
  assert.equal(prospect.posts[0].fromName, "Daysi Quiles");
});

test("only a current change request promotes a SendBlue chat, even on first contact", async () => {
  const prev = process.env.MISSIVE_LABEL_MIA_INBOX_ID;
  process.env.MISSIVE_LABEL_MIA_INBOX_ID = "lab-demos";
  try {
    const h = harness();
    await processSendblueForMissive(inbound({ content: "Please cancel" }), { internal: false }, h.deps);
    assert.deepEqual(h.posts[0].addSharedLabels, ["lab-today", "lab-demos"]);
    for (const message of [
      { content: "Perfect, see you tomorrow!" },
      { content: "Please reschedule", date_sent: "2026-12-21T04:59:59Z" },
      { content: "Please cancel", date_sent: "bad date" },
    ]) {
      const fresh = harness();
      await processSendblueForMissive(inbound(message), { internal: false }, fresh.deps);
      assert.deepEqual(fresh.posts[0].addSharedLabels, ["lab-today"]);
      assert.deepEqual(fresh.intents, []);
    }
  } finally {
    if (prev === undefined) delete process.env.MISSIVE_LABEL_MIA_INBOX_ID;
    else process.env.MISSIVE_LABEL_MIA_INBOX_ID = prev;
  }
});

test("unset parent Demos leaves new-thread category labels unchanged", async () => {
  const prev = process.env.MISSIVE_LABEL_MIA_INBOX_ID;
  delete process.env.MISSIVE_LABEL_MIA_INBOX_ID;
  try {
    const h = harness();
    await processSendblueForMissive(inbound({ message_handle: "h-noparent" }), { internal: false }, h.deps);
    assert.deepEqual(h.posts[0].addSharedLabels, ["lab-today"]);
  } finally {
    if (prev === undefined) delete process.env.MISSIVE_LABEL_MIA_INBOX_ID;
    else process.env.MISSIVE_LABEL_MIA_INBOX_ID = prev;
  }
});

test("oversized payloads are skipped", async () => {
  const h = harness();
  const r = await processSendblueForMissive(
    inbound({ participants: ["x".repeat(300 * 1024)] } as SendbluePayloadLike),
    { internal: false },
    h.deps
  );
  assert.equal(r.action, "too_large");
});

test("a setter handoff stays on the day roster until a prospect replies in the existing chat", async () => {
  const prior = process.env.MISSIVE_LABEL_MIA_INBOX_ID;
  process.env.MISSIVE_LABEL_MIA_INBOX_ID = "lab-demos";
  try {
    const h = harness();
    const demo = {
      key: "booking:demo", name: "Example", phone: "+12025550100", email: null,
      demoDate: NOW, status: "pending", openRequest: false,
    };
    h.deps.route = async (_id, m) => textRoute(demo, m, NOW);
    h.postResult.conversationId = "chat";
    const routes: string[] = [];
    h.deps.db.upsertConversation = async (_id, route) => {
      routes.push(route);
      return { missiveConversationId: h.conversationId };
    };
    await processSendblueForMissive(inbound({
      from_number: "+12109192134", content: "Your demo is at 3pm. If you need to reschedule, text here.",
    }), { internal: false }, h.deps);
    assert.deepEqual(h.posts[0].addSharedLabels, ["lab-today"]);
    assert.equal(h.intents.length, 0);

    await processSendblueForMissive(inbound({
      message_handle: "out", is_outbound: true, content: "See you at 3pm",
    }), { internal: false }, h.deps);
    assert.equal(h.posts[1].addSharedLabels, undefined);

    await processSendblueForMissive(inbound({
      from_number: demo.phone, message_handle: "prospect", content: "Can we reschedule?",
    }), { internal: false }, h.deps);
    assert.deepEqual(routes, ["context", "context", "request"]);
    assert.deepEqual(h.posts[2].addSharedLabels, ["lab-demos"]);
    assert.equal(h.posts[2].conversationId, "chat");
    assert.deepEqual(h.intents, [{ intent: "reschedule", groupId: "grp1", conversationId: "chat" }]);
  } finally {
    if (prior === undefined) delete process.env.MISSIVE_LABEL_MIA_INBOX_ID;
    else process.env.MISSIVE_LABEL_MIA_INBOX_ID = prior;
  }
});

test("failed mapping or queue writes release the inbound claim for catch-up", async () => {
  for (const stage of ["mapping", "queue"]) {
    const h = harness();
    const msg = inbound({ content: "Please cancel" });
    const retry = { ...h.deps, db: { ...h.deps.db } };
    const fail = async (): Promise<never> => { throw Error("transient"); };
    if (stage === "mapping") h.deps.db.upsertConversation = fail;
    else h.deps.onRescheduleIntent = fail;
    assert.equal((await processSendblueForMissive(msg, { internal: false }, h.deps)).action, "post_failed");
    assert.equal(h.forwarded.size, 0);
    assert.equal(h.posts.length, 0);
    assert.equal((await processSendblueForMissive(msg, { internal: false }, retry)).action, "forwarded");
    assert.equal(h.posts.length, 1);
    assert.equal(h.intents.length, 1);
  }
});

test("an empty 201 still carries action labels, while a rebooked request cannot reopen", async () => {
  const before = process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID;
  process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID = "requests";
  try {
    for (const open of [true, false]) {
      const h = harness();
      h.deps.onRescheduleIntent = async () => open;
      const msg = inbound({ content: "Please cancel" });
      const result = await processSendblueForMissive(msg, { internal: false }, h.deps);
      assert.equal(result.action, "forwarded");
      assert.equal(h.posts[0].addSharedLabels?.includes("requests"), open);
    }
  } finally {
    if (before === undefined) delete process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID;
    else process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID = before;
  }
});
