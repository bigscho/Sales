import assert from "node:assert/strict";
import test from "node:test";
import {
  discoverConversationForGroup,
  getMissiveMessage,
  getSharedLabelIds,
  messagesBelongToGroup,
  missiveEnabled,
  postCustomChannelMessage,
  setConversationLabelsBatch,
  type PostMessageOptions,
} from "./missive";

const ENV = {
  MISSIVE_BRIDGE_ENABLED: "true",
  MISSIVE_API_TOKEN: "tok",
  MISSIVE_CUSTOM_CHANNEL_ID: "chan-1",
  MISSIVE_ORGANIZATION_ID: "org-1",
};

const OPTS: PostMessageOptions = {
  groupId: "grp1",
  fromName: "Daysi Quiles",
  fromId: "+14258706396",
  bodyHtml: "hello",
  externalId: "handle-1",
  outbound: false,
};

type FetchCall = { url: string; init: RequestInit };

function fakeFetch(responses: Array<{ status: number; body?: string; headers?: Record<string, string> }>) {
  const calls: FetchCall[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init || {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(next.body ?? "", {
      status: next.status,
      headers: next.headers,
    });
  }) as typeof fetch;
  return { impl, calls };
}

function fakeFetchByUrl(
  handler: (url: string) => { status: number; body?: string; headers?: Record<string, string> }
) {
  const calls: FetchCall[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init || {} });
    const next = handler(String(url));
    return new Response(next.body ?? "", {
      status: next.status,
      headers: next.headers,
    });
  }) as typeof fetch;
  return { impl, calls };
}

test("missiveEnabled requires flag + token + channel id", () => {
  assert.equal(missiveEnabled(ENV), true);
  assert.equal(missiveEnabled({ ...ENV, MISSIVE_BRIDGE_ENABLED: "yes" }), false);
  assert.equal(missiveEnabled({ ...ENV, MISSIVE_API_TOKEN: "" }), false);
  assert.equal(missiveEnabled({ ...ENV, MISSIVE_CUSTOM_CHANNEL_ID: undefined }), false);
});

test("empty 201 body is success with a null conversation id (never throws)", async () => {
  const { impl } = fakeFetch([{ status: 201, body: "" }]);
  const r = await postCustomChannelMessage(OPTS, ENV, impl);
  assert.deepEqual(r, { ok: true, status: 201, conversationId: null });
});

test("201 with a JSON body extracts the conversation id (object and string forms)", async () => {
  const obj = fakeFetch([
    { status: 201, body: JSON.stringify({ messages: { conversation: { id: "conv-9" } } }) },
  ]);
  assert.equal((await postCustomChannelMessage(OPTS, ENV, obj.impl)).conversationId, "conv-9");
  const str = fakeFetch([
    { status: 200, body: JSON.stringify({ messages: { conversation: "conv-8" } }) },
  ]);
  assert.equal((await postCustomChannelMessage(OPTS, ENV, str.impl)).conversationId, "conv-8");
});

test("unparseable success body degrades to null conversation id", async () => {
  const { impl } = fakeFetch([{ status: 201, body: "not-json{{" }]);
  const r = await postCustomChannelMessage(OPTS, ENV, impl);
  assert.equal(r.ok, true);
  assert.equal(r.conversationId, null);
});

test("message payload shape: references, external_id, from/to orientation, no notification", async () => {
  const { impl, calls } = fakeFetch([{ status: 201 }]);
  await postCustomChannelMessage(OPTS, ENV, impl);
  const sent = JSON.parse(String(calls[0].init.body)) as { messages: Record<string, unknown> };
  const m = sent.messages;
  assert.equal(m.account, "chan-1");
  assert.equal(m.organization, "org-1");
  assert.deepEqual(m.references, ["sb-group:grp1"]);
  assert.equal(m.external_id, "sb-msg:handle-1");
  assert.equal((m.from_field as { id: string }).id, "+14258706396");
  assert.equal((m.from_field as { name: string }).name, "Daysi Quiles");
  assert.equal((m.to_fields as { id: string }[])[0].id, "+13137683591");
  assert.equal("notification" in m, false);

  const titled = fakeFetch([{ status: 201 }]);
  await postCustomChannelMessage(
    { ...OPTS, conversationSubject: "Daysi Quiles · Demo" },
    ENV,
    titled.impl
  );
  const titledMsg = (JSON.parse(String(titled.calls[0].init.body)) as { messages: Record<string, unknown> })
    .messages;
  assert.equal(titledMsg.conversation_subject, "Daysi Quiles · Demo");

  const out = fakeFetch([{ status: 201 }]);
  await postCustomChannelMessage({ ...OPTS, outbound: true }, ENV, out.impl);
  const m2 = (JSON.parse(String(out.calls[0].init.body)) as { messages: Record<string, unknown> }).messages;
  assert.equal((m2.from_field as { id: string }).id, "+13137683591");
  assert.equal((m2.to_fields as { id: string }[])[0].id, "+14258706396");
});

test("retries on 429 respecting Retry-After, then succeeds", async () => {
  const { impl, calls } = fakeFetch([
    { status: 429, headers: { "retry-after": "0" } },
    { status: 201, body: "" },
  ]);
  const r = await postCustomChannelMessage(OPTS, ENV, impl);
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
});

test("a hard 4xx does not retry and reports failure", async () => {
  const { impl, calls } = fakeFetch([{ status: 400, body: "{}" }]);
  const r = await postCustomChannelMessage(OPTS, ENV, impl);
  assert.deepEqual(r, { ok: false, status: 400, conversationId: null });
  assert.equal(calls.length, 1);
});

test("messagesBelongToGroup matches sb-group references and known sb-msg handles", () => {
  const known = new Set(["h1"]);
  assert.equal(
    messagesBelongToGroup([{ references: ["sb-group:grp1"] }], "grp1", new Set()),
    true
  );
  assert.equal(messagesBelongToGroup([{ external_id: "sb-msg:h1" }], "grp1", known), true);
  assert.equal(messagesBelongToGroup([{ external_id: "sb-msg:h2" }], "grp1", known), false);
  assert.equal(messagesBelongToGroup([{}], "grp1", known), false);
});

test("discoverConversationForGroup scans conversations and stops at the match", async () => {
  const now = Date.now();
  const { impl } = fakeFetchByUrl((url) => {
    if (url.includes("/conversations?") || url.endsWith("/conversations")) {
      return {
        status: 200,
        body: JSON.stringify({
          conversations: [
            { id: "c1", last_activity_at: Math.floor(now / 1000) - 60 },
            { id: "c2", last_activity_at: Math.floor(now / 1000) - 120 },
          ],
        }),
      };
    }
    if (url.includes("/conversations/c1/messages")) {
      return { status: 200, body: JSON.stringify({ messages: [{ external_id: "sb-msg:other" }] }) };
    }
    if (url.includes("/conversations/c2/messages")) {
      return { status: 200, body: JSON.stringify({ messages: [{ references: ["sb-group:grp1"] }] }) };
    }
    return { status: 404, body: "{}" };
  });
  const id = await discoverConversationForGroup("grp1", new Set(), ENV, impl, now);
  assert.equal(id, "c2");
});

test("discoverConversationForGroup matches sb-group metadata before fetching messages", async () => {
  const now = Date.now();
  const { impl, calls } = fakeFetchByUrl((url) => {
    if (url.includes("/conversations?")) {
      return {
        status: 200,
        body: JSON.stringify({
          conversations: [
            {
              id: "c-meta",
              last_activity_at: Math.floor(now / 1000) - 30,
              subject: "sb-group:grp-meta",
              authors: [{ address: "+14258706396" }],
            },
          ],
        }),
      };
    }
    return { status: 500, body: "should not fetch messages" };
  });
  const id = await discoverConversationForGroup("grp-meta", new Set(), ENV, impl, now);
  assert.equal(id, "c-meta");
  assert.equal(calls.some((c) => c.url.includes("/messages")), false);
});

test("discoverConversationForGroup gives up past the 14-day bound", async () => {
  const now = Date.now();
  const old = Math.floor(now / 1000) - 20 * 24 * 60 * 60;
  const { impl, calls } = fakeFetch([
    { status: 200, body: JSON.stringify({ conversations: [{ id: "c1", last_activity_at: old }] }) },
  ]);
  const id = await discoverConversationForGroup("grp1", new Set(), ENV, impl, now);
  assert.equal(id, null);
  assert.equal(calls.length, 1); // never fetched c1's messages
});

test("getMissiveMessage returns from/to/cc/subject for email-filter enrichment", async () => {
  const { impl, calls } = fakeFetch([
    {
      status: 200,
      body: JSON.stringify({
        messages: {
          id: "m1",
          subject: "Declined: Rich Gailey",
          preview: "Rich declined",
          body: "<p>Rich Gailey declined this invitation.</p>",
          type: "email",
          from_field: { name: "Google Calendar", address: "calendar-notification@google.com" },
          to_fields: [{ name: "Colin", address: "colin@grsfd.co" }],
          cc_fields: [{ address: "matthew@grsfd.co" }],
          headers: { "List-Unsubscribe": "<mailto:unsub@example.com>" },
        },
      }),
    },
  ]);
  const msg = await getMissiveMessage("m1", ENV, impl);
  assert.equal(msg?.id, "m1");
  assert.equal(msg?.subject, "Declined: Rich Gailey");
  assert.equal(msg?.from_field?.address, "calendar-notification@google.com");
  assert.equal(msg?.to_fields?.[0]?.address, "colin@grsfd.co");
  assert.equal(msg?.cc_fields?.[0]?.address, "matthew@grsfd.co");
  assert.match(calls[0].url, /\/messages\/m1$/);
});

test("setConversationLabelsBatch reports merged conversation ids", async () => {
  const { impl, calls } = fakeFetch([
    { status: 200, body: JSON.stringify({ conversations: [{ id: "merged-1" }] }) },
  ]);
  const results = await setConversationLabelsBatch(
    [{ id: "orig-1", addSharedLabels: ["lab1"] }],
    ENV,
    impl
  );
  assert.deepEqual(results, [{ requestedId: "orig-1", resultId: "merged-1", ok: true }]);
  assert.match(calls[0].url, /\/conversations\/orig-1$/);
  const body = JSON.parse(String(calls[0].init.body)) as {
    conversations: Record<string, unknown>[];
  };
  assert.deepEqual(body.conversations[0].add_shared_labels, ["lab1"]);
  assert.equal(body.conversations[0].organization, "org-1");
  assert.equal("close" in body.conversations[0], false);
});

test("merged mappings yield a single patch with the union of every needed label", async () => {
  const { impl, calls } = fakeFetch([
    { status: 200, body: JSON.stringify({ conversations: [{ id: "survivor" }] }) },
  ]);
  const results = await setConversationLabelsBatch([
    { id: "survivor", addSharedLabels: ["today", "demos"], removeSharedLabels: ["next", "stale"] },
    { id: "survivor", addSharedLabels: ["next"], removeSharedLabels: ["today", "demos", "stale"] },
  ], ENV, impl);
  assert.equal(results.length, 1);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)).conversations, [{
    id: "survivor", organization: ENV.MISSIVE_ORGANIZATION_ID,
    add_shared_labels: ["today", "demos", "next"], remove_shared_labels: ["stale"],
  }]);
});

test("reordered and partial PATCH responses cannot swap group destinations", async () => {
  const updates = [{ id: "a", addSharedLabels: ["today"] }, { id: "b", removeSharedLabels: ["today"] }];
  const run = async (ids: string[]) => {
    const { impl } = fakeFetch([{ status: 200, body: JSON.stringify({ conversations: ids.map(id => ({ id })) }) }]);
    return setConversationLabelsBatch(updates, ENV, impl);
  };
  const reordered = await run(["b", "a"]);
  assert.deepEqual(reordered.map(r => r.resultId), ["a", "b"]);
  const partial = await run(["b"]);
  assert.deepEqual(partial.map(r => r.ok), [false, true]);
  const ambiguous = await run(["third", "fourth"]);
  assert.deepEqual(ambiguous.map(r => r.resultId), [null, null]);
});

test("label updates wait the full Retry-After, including the JSON retry_after body", async () => {
  const waits: number[] = [];
  const pause = async (ms: number) => {
    waits.push(ms);
  };
  const header = fakeFetch([
    { status: 429, headers: { "retry-after": "3" } },
    { status: 200, body: JSON.stringify({ conversations: [{ id: "c1" }] }) },
  ]);
  const headerResult = await setConversationLabelsBatch(
    [{ id: "c1", addSharedLabels: ["today"] }],
    ENV,
    header.impl,
    { sleep: pause, gapMs: 0 }
  );
  assert.equal(headerResult[0].ok, true);
  assert.equal(header.calls.length, 2);
  assert.deepEqual(waits, [3000]);

  waits.length = 0;
  const body = fakeFetch([
    {
      status: 429,
      body: JSON.stringify({ error: { message: "Too many requests", params: { retry_after: 3 } } }),
    },
    { status: 200, body: JSON.stringify({ conversations: [{ id: "c2" }] }) },
  ]);
  const bodyResult = await setConversationLabelsBatch(
    [{ id: "c2", addSharedLabels: ["today"] }],
    ENV,
    body.impl,
    { sleep: pause, gapMs: 0 }
  );
  assert.equal(bodyResult[0].ok, true);
  assert.deepEqual(waits, [3000]);
});

test("label batches stay serial and pause between batches of 25", async () => {
  const waits: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const updates = Array.from({ length: 26 }, (_, i) => ({ id: `c${i}`, addSharedLabels: ["today"] }));
  const impl = (async (url: string | URL | Request) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    const ids = String(url).split("/conversations/")[1].split(",").map(decodeURIComponent);
    return new Response(JSON.stringify({ conversations: ids.map((id) => ({ id })) }), { status: 200 });
  }) as typeof fetch;
  const results = await setConversationLabelsBatch(updates, ENV, impl, {
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(results.length, 26);
  assert.equal(results.every((r) => r.ok), true);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(waits, [250]);
});

test("overlapping label refreshes do not PATCH Missive at the same time", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const impl = (async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight--;
    return new Response(JSON.stringify({ conversations: [{ id: "shared" }] }), { status: 200 });
  }) as typeof fetch;
  await Promise.all([
    setConversationLabelsBatch([{ id: "shared", addSharedLabels: ["today"] }], ENV, impl, { gapMs: 0 }),
    setConversationLabelsBatch([{ id: "shared", removeSharedLabels: ["today"] }], ENV, impl, { gapMs: 0 }),
  ]);
  assert.equal(maxInFlight, 1);
});

test("email cleanup refuses merged, incomplete and inaccessible snapshots", async () => {
  const { impl } = fakeFetch([
    { status: 200, body: JSON.stringify({ conversations: [{ id: "survivor", shared_labels: [{ id: "demos" }] }] }) },
    { status: 200, body: JSON.stringify({ conversations: [{ id: "one" }] }) },
    { status: 404 },
    { status: 200, body: "invalid" },
    { status: 200, body: JSON.stringify({ conversations: [{ id: "one", shared_labels: [{ id: "mail" }] }] }) },
  ]);
  for (let i = 0; i < 4; i++) assert.equal(await getSharedLabelIds("one", ENV, impl), null);
  assert.deepEqual(await getSharedLabelIds("one", ENV, impl), ["mail"]);
});
