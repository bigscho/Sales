// Called only by the isolated smoke runner, after it seeds a pending demo.
export async function checkTextFlow(now: Date) {
  const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
  const { createHmac } = await import("node:crypto");
  const { NextRequest } = await import("next/server");
  const phone = "+12025550100", setter = "+12025550101", line = "+12025550199";
  const minutesAgo = (minutes: number) => new Date(+now - minutes * 60_000).toISOString();
  const inbound = { is_outbound: false, sendblue_number: line, to_number: line };
  const messages = [
    { ...inbound, message_type: "message", group_id: "", from_number: phone, number: phone,
      date_sent: minutesAgo(3), message_handle: "fixture-change", content: "Can we reschedule my demo?" },
    { ...inbound, message_type: "group", group_id: "fixture-group", from_number: setter,
      participants: [line, phone, setter], date_sent: minutesAgo(4), message_handle: "fixture-opener",
      content: "Your demo is booked. If you need to reschedule, let us know." },
  ];
  type Post = { external_id: string; references: string[]; add_shared_labels?: string[] };
  const posts: Post[] = [];
  const sends: unknown[] = [];
  const unexpected: string[] = [];
  let merged = false;
  const originalFetch = globalThis.fetch;
  const originalTeam = process.env.GRASSFED_TEAM_PHONES;
  const originalLive = process.env.SENDBLUE_LIVE;
  try {
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (method === "GET" && path === "/api/v2/messages") return Response.json({ messages });
      if (method === "POST" && path === "/v1/messages") {
        const post: Post = JSON.parse(String(init?.body)).messages;
        posts.push(post);
        const conversation = post.external_id === "sb-msg:fixture-change" ? "fixture-direct" : "fixture-roster";
        return Response.json({ messages: { conversation } }, { status: 201 });
      }
      if (method === "PATCH" && /^\/v1\/conversations\/fixture-(direct|roster)$/.test(path)) {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/v1/conversations/fixture-direct/messages") {
        return Response.json({ messages: merged ? posts : [posts[1]] });
      }
      if (method === "POST" && path === "/api/send-message") {
        sends.push(JSON.parse(String(init?.body)));
        return Response.json({ status: "QUEUED", message_handle: "fixture-outbound" });
      }
      unexpected.push(method + " " + path);
      throw new Error("Unexpected text fixture request " + path);
    };
    process.env.GRASSFED_TEAM_PHONES = setter;
    process.env.SENDBLUE_LIVE = "true"; // The real transport is replaced above.
    const { runBridgeCatchup } = await import("../src/lib/demo-coordinator/bridge-prod");
    const { POST } = await import("../src/app/api/webhooks/missive/route");
    assert.equal((await runBridgeCatchup(now))?.forwarded, 2);
    assert.equal((await runBridgeCatchup(now))?.forwarded, 0);
    assert.deepEqual(posts.map(p => p.external_id), ["sb-msg:fixture-opener", "sb-msg:fixture-change"]);
    assert.deepEqual(posts[0].references, ["sb-group:fixture-group"]);
    assert.match(posts[1].references[0], /^sb-group:dm:/);
    const actions = (p: Post) => p.add_shared_labels?.filter(id => ["parent", "same"].includes(id)).sort() ?? [];
    assert.deepEqual(actions(posts[0]), []);
    assert.deepEqual(actions(posts[1]), ["parent", "same"]);

    const content = "What time works better?";
    async function reply(id: string) {
      const body = JSON.stringify({ message: { id, body: "<p>" + content + "</p>" }, conversation: { id: "fixture-direct" } });
      const signature = createHmac("sha256", process.env.MISSIVE_WEBHOOK_SECRET!).update(body).digest("hex");
      const response = await POST(new NextRequest("https://example.invalid/api/webhooks/missive", {
        method: "POST", body, headers: { "x-hook-signature": "sha256=" + signature },
      }));
      assert.equal(response.status, 200);
      return response.json();
    }
    assert.equal((await reply("fixture-reply")).sent, true);
    assert.equal((await reply("fixture-reply")).duplicate, true);
    merged = true;
    assert.deepEqual(await reply("fixture-merged"), { sent: false, reason: "no_group" });
    assert.deepEqual(sends, [{ number: phone, from_number: line, content }]);
    assert.deepEqual(unexpected, []);
  } finally {
    if (originalLive === undefined) delete process.env.SENDBLUE_LIVE;
    else process.env.SENDBLUE_LIVE = originalLive;
    if (originalTeam === undefined) delete process.env.GRASSFED_TEAM_PHONES;
    else process.env.GRASSFED_TEAM_PHONES = originalTeam;
    globalThis.fetch = originalFetch;
  }
}
