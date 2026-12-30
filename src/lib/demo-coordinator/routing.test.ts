import test from "node:test";
import assert from "node:assert/strict";
import { activeDemo, chooseDemo, demoRelevance, HOUR, type ScheduledDemo } from "./routing";
import { calendlySlot, decideEmailFilter, type EmailFilterLookups, type IncomingEmail } from "./email-filter";
import { enrichEmailFromMissive } from "./email-filter-prod";
import { emailLabelsFor, emailRecord, removableEmailLabels, retryableEmail, wantedEmails } from "./email-lifecycle";
import { prepareHistory, textDemo, textReason, textRoute } from "./text-routing";

const now = new Date("2026-12-30T15:00Z");
const demo: ScheduledDemo = {
  name: "Test Agent", phone: "+1 202-555-0100", email: "invited@example.org",
  key: "booking:demo", status: "pending", demoDate: new Date(+now + HOUR), openRequest: false,
};
const email: IncomingEmail = {
  conversationId: "thread", messageId: "message", fromEmail: "personal@example.org",
  fromName: demo.name, subject: "Re: times", toEmails: ["admin@grassfed.tech"],
  ccEmails: [], headers: {}, preview: "", body: "Sure", receivedAt: now,
};
const deps: EmailFilterLookups = {
  findBookedProspects: async () => [demo],
  findClientByEmail: async () => null,
  findClientByName: async () => null,
};
const decide = (change: Partial<IncomingEmail>, override: Partial<EmailFilterLookups> = {}) =>
  decideEmailFilter({ ...email, ...change }, { ...deps, ...override }, { now, env: {} });

test("alternate addresses need unambiguous evidence plus relevant new words", async () => {
  assert.equal((await decide({ body: "Can you send the meeting link?" })).demo?.key, demo.key);
  assert.equal((await decide({ fromName: null, body: "Can we reschedule? 202-555-0100" })).kind, "request");
  assert.equal((await decide({ fromName: null, body: "Thanks\nOn Wednesday Test Agent wrote: 202-555-0100" })).action, "skip");
  assert.equal((await decide({ body: "Can we move our demo?" }, {
    findBookedProspects: async () => [demo, { ...demo, key: "other", email: "other@example.org", phone: null }],
  })).reason, "no_unique_demo");
  assert.equal((await decide({ toEmails: [], body: "Can we reschedule?" })).reason, "not_closer_inbox");
});

test("only a scheduling question establishes context for an email one-word answer", async () => {
  assert.equal((await decide({})).action, "skip");
  assert.equal((await decide({ fromName: null }, {
    threadEvidence: async () => ({ previous: "Could we reschedule to 3pm?", recipients: [demo.email!] }),
  })).kind, "request");
  assert.equal((await decide({}, { threadEvidence: async () => ({ promo: true }) })).reason, "promo_reply");
  assert.equal((await decide({ fromEmail: demo.email, subject: "Re: Grassfed 2027", body: "I need to change our appointment" })).kind, "request");
});

test("HTML quotes and styles never supply alternate identity", async () => {
  const fetched = await enrichEmailFromMissive({ ...email, fromName: null }, {
    listConversationMessages: async () => [],
    getMessage: async () => ({ body: "<style>.test{color:red}</style>Thanks<blockquote>Test Agent 2025550100</blockquote>" }),
  });
  assert.equal(fetched.body, "Thanks");
  assert.equal((await decide(fetched)).reason, "no_unique_demo");
});

test("client on the invite is excluded even on a different email or calendar notification", async () => {
  const client = { findClientByEmail: async (e: string) => e === demo.email ? { email: e, name: demo.name, reason: "paid" } : null };
  assert.equal((await decide({ body: "Reschedule my demo" }, client)).action, "exclude_client");
  assert.equal((await decide({ fromEmail: "notifications@calendly.com", subject: "Canceled: Test Agent" }, client)).action, "exclude_client");
});

test("a booking is not a blanket pass for reconnects, promos or post-demo service", async () => {
  for (const subject of ["Re: Grassfed Recap", "Re: Reconnect", "Re: Grassfed 2027"]) {
    assert.notEqual((await decide({ subject, fromEmail: demo.email, body: "Can I see the promos?" })).action, "route_to_mia");
  }
  assert.equal((await decide({ body: "Your service was disappointing" }, {
    findBookedProspects: async () => [{ ...demo, status: "showed" }],
  })).action, "skip");
  assert.equal((await decide({ fromEmail: "notifications@calendly.com", subject: "Test Agent reconfirmed attendance" })).reason, "routine_calendar_notice");
});

test("a verifiable canceled Calendly sales event survives the active feed disappearing", async () => {
  const msg = {
    fromEmail: "notifications@calendly.com", subject: "Canceled: Grassfed Demo with Test Agent on 31 December 2026",
    calendlyEventId: "uuid", body: "Invitee Email: invited@example.org Event Date/Time: 01:00pm - Thursday, 31 December 2026 (Eastern Time - US & Canada)",
  };
  const none = { findBookedProspects: async () => [] };
  assert.equal((await decide(msg, none)).demo?.key, "calendly:uuid");
  assert.equal((await decide({ ...msg, subject: msg.subject.replace("Demo", "Intro") }, none)).action, "skip");
  assert.equal((await decide({ ...msg, calendlyEventId: undefined }, none)).action, "skip");
});

test("the next live slot wins over an earlier cancellation, even if the earlier date is closer", () => {
  const canceled = { ...demo, key: "old", demoDate: now, status: "cancelled" };
  assert.equal(chooseDemo([canceled, demo], now)?.key, demo.key);
  assert.equal(activeDemo({ ...demo, status: "showed" }, now), false);
  assert.equal(activeDemo({ ...demo, demoDate: new Date(+now - 3 * HOUR) }, now), false);
});

test("current Eastern slot and newest notice win, while requests survive the slot until midnight", () => {
  assert.equal(calendlySlot("Updated: Person - 11:00am Wed, 30 Dec 2026 - Demo")?.toISOString(), demo.demoDate.toISOString());
  assert.equal(calendlySlot("Updated: Person - 12:30pm Wed, 17 Jun 2026 - Demo")?.toISOString(), "2026-06-17T16:30:00.000Z");
  const notice = emailRecord(email, { action: "route_to_mia", kind: "update", reason: "change", demo, noticeTime: demo.demoDate }, now)!;
  const rows = [
    notice,
    { ...notice, conversationId: "duplicate", receivedAt: new Date(+now - 1000) },
    { ...notice, conversationId: "wrong-slot", noticeTime: now, receivedAt: new Date(+now + 5000) },
    { ...notice, conversationId: "request", kind: "request" },
    { ...notice, conversationId: "cancel", kind: "cancel" },
  ];
  assert.deepEqual(wantedEmails(rows, [demo], now), new Set(["thread", "request", "cancel"]));
  assert.deepEqual(wantedEmails(rows, [demo], new Date(+now + 5 * HOUR)), new Set(["request", "cancel"]));
  assert.equal(wantedEmails(rows, [demo], now, new Set([demo.key])).size, 0);
  assert.equal(wantedEmails(rows, [{ ...demo, status: "showed" }], now).size, 0);
});

test("retries, stale webhooks and lookup failures cannot clear labels", () => {
  const prior = emailRecord(email, { action: "route_to_mia", kind: "reply", reason: "response", demo }, now)!;
  const skip = { action: "skip_noise" as const, reason: "promo_reply" };
  const newer = { ...email, receivedAt: new Date(+now + 1), messageId: "new" };
  assert.equal(emailRecord(email, skip, now, prior), null);
  assert.equal(emailRecord({ ...newer, receivedAt: new Date(+now - 1) }, skip, now, prior), null);
  assert.equal(emailRecord(newer, { ...skip, reason: "ai_failed" }, now, prior), null);
  assert.equal(emailRecord(newer, skip, now, prior)?.kind, "rejected");
  assert.equal(emailRecord(newer, skip, now, { ...prior, kind: "request" }), null);
});

test("email cleanup respects other subtags and unrelated labels", () => {
  const labels = { MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "email", MISSIVE_LABEL_MIA_INBOX_ID: "parent",
    MISSIVE_LABEL_TODAYS_DEMOS_ID: "today", MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID: "tomorrow",
    MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID: "open" };
  assert.deepEqual(removableEmailLabels(["email", "parent", "open", "other"], labels), ["email"]);
  assert.deepEqual(removableEmailLabels(["email", "parent", "other"], labels), ["email", "parent"]);
});

test("direct inbound and outbound history join by prospect AND receiving line, without creating a group", () => {
  const phone = "+12025550100", line = "+12025550101";
  const inbound = { group_id: "", from_number: phone, to_number: line, content: "Yes", is_outbound: false };
  const { direct, history } = prepareHistory([
    { from_number: line, to_number: phone, is_outbound: true, content: "Reschedule to Tuesday?" },
    inbound, { ...inbound, to_number: "+12025550102" }, { ...inbound, from_number: "+13137683591" },
    { ...inbound, participants: [phone, line, "+12025550104"] }, { ...inbound, group_id: "dm:fake" },
  ]);
  assert.equal(history.length, 3);
  assert.equal(direct.size, 2);
  const id = history[1].group_id!;
  assert.equal(history[0].group_id, id);
  assert.notEqual(history[2].group_id, id);
  assert.deepEqual(direct.get(id), { phone, line });
  assert.equal(textDemo([demo], id, null, [phone.slice(-10)], now), demo);
  assert.equal(textDemo([demo], id, null, ["2025550173"], now), null);
  assert.equal(textReason(demo, history[1], now, "Reschedule to Tuesday?"), "request");
  assert.equal(textReason(demo, history[1], now, "Want our New Year's special?"), null);
  assert.equal(textReason(demo, { ...history[1], content: "Can't make it today" }, now), "request");
});

test("an open reschedule keeps a short text answer useful after a no-show", () => {
  const stale = { ...demo, status: "no_show", openRequest: true };
  assert.equal(textReason(stale, { content: "Sure" }, now), "reply");
  assert.equal(textReason(demo, { content: 'Loved “Can we reschedule?”' }, now), null);
  assert.equal(textReason(demo, { content: "Please pause all campaigns" }, now), null);
  assert.equal(demoRelevance({ demo, now, channel: "direct", text: "Sure" }), "unrelated");
});

test("route by author, never discard a prospect's first message or an alternate reschedule", () => {
  const m = { group_id: "group", from_number: demo.phone, content: "Please cancel" };
  assert.equal(textRoute(demo, m, now), "request");
  assert.equal(textRoute(demo, { ...m, from_number: "+12025550109" }, now), "request");
  assert.equal(textRoute(demo, { ...m, from_number: "alt@example.org", content: "Sure" }, now, "Reschedule to Friday?"), "request");
  assert.equal(textRoute(demo, { ...m, group_id: "dm:test", content: "Yes" }, now, "Reschedule to Friday?"), "request");
  assert.equal(textRoute(demo, { ...m, from_number: "+12025550109", content: "If you need to cancel, let us know" }, now), "context");
});

test("configured setter Apple IDs are inbound team context on webhook and catch-up", () => {
  const old = process.env.SENDBLUE_INTERNAL_GROUPS;
  process.env.SENDBLUE_INTERNAL_GROUPS = "setters:setter@example.org,+12025550109";
  try {
    for (const number of ["Setter@example.org", "+12025550109"]) {
      const m = { group_id: "group", number, content: "See you at 2pm", is_outbound: false };
      assert.equal(textRoute(demo, m, now), "context");
      assert.equal(textRoute(demo, { ...m, number: demo.phone, content: "Can we reschedule?" }, now), "request");
    }
  } finally {
    if (old === undefined) delete process.env.SENDBLUE_INTERNAL_GROUPS;
    else process.env.SENDBLUE_INTERNAL_GROUPS = old;
  }
});

test("Demos only includes today’s changes while reference mail stays under Demo Emails", async () => {
  const env = { MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "email", MISSIVE_LABEL_MIA_INBOX_ID: "demos" };
  for (const [subject, body, action] of [
    ["Declined: Demo", "", true],
    ["Canceled: Demo", "", true],
    ["Proposed new time: Demo", "", true],
    ["Tentatively Accepted: Demo", "", false],
    ["Updated: Demo", "", false],
    ["Re: Demo", "Perfect, see you tomorrow!", false],
    ["Re: Demo", "Can you send the meeting link?", false],
    ["Re: Demo", "I cannot attend", true],
    ["Re: Demo", "Could we move it to Friday?", true],
  ] as const) {
    const decision = await decide({ fromEmail: demo.email, subject, body });
    const row = emailRecord(email, decision, now);
    assert.ok(row, subject + " " + body + " " + decision.reason);
    assert.deepEqual(emailLabelsFor(row, now, env), action ? ["email", "demos"] : ["email"], subject + body);
  }
});

test("a late cancellation expires at Eastern midnight regardless of demo time, retry or new pleasantry", () => {
  const env = { MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "email", MISSIVE_LABEL_MIA_INBOX_ID: "demos" };
  for (const midnight of ["2026-12-31T05:00:00Z", "2026-07-01T04:00:00Z"]) {
    const next = new Date(midnight);
    const sent = new Date(+next - 1000);
    const future = { ...demo, demoDate: new Date(+next + 3 * 86400000) };
    const row = emailRecord({ ...email, receivedAt: sent }, { action: "route_to_mia", kind: "cancel", reason: "decline", demo: future }, sent)!;
    assert.deepEqual(emailLabelsFor(row, sent, env), ["email", "demos"]);
    assert.deepEqual(emailLabelsFor(row, next, env), []);
    assert.equal(wantedEmails([row], [future], sent).size, 1);
    assert.equal(wantedEmails([row], [future], next).size, 0);
    const reply = { ...email, messageId: "later", receivedAt: next };
    assert.equal(emailRecord(reply, { action: "route_to_mia", kind: "reply", reason: "reply", demo: future }, next, row), null);
  }
});

test("confirming the original slot stays separate from choosing a new one", () => {
  for (const channel of ["email", "group", "direct"] as const) {
    const input = { demo, now, channel, text: "Sure" };
    assert.equal(demoRelevance({ ...input, previous: "Can we reschedule to Friday?" }), "request");
    assert.notEqual(demoRelevance({ ...input, previous: "Still on for our demo tomorrow?" }), "request");
    for (const text of ["Perfect, see you tomorrow!", "Already rescheduled", "No need to cancel", "I don't need to reschedule", "Running late", "Can you send the link?"]) {
      assert.notEqual(demoRelevance({ ...input, text }), "request", text);
    }
    for (const text of ["I can’t attend", "Can we do Thursday instead?", "I have a conflict", "Please cancel", "Could we move our call to Friday?"]) {
      assert.equal(demoRelevance({ ...input, text }), "request", text);
    }
  }
});

test("current decline or cancellation overrides the update or confirmation subject", async () => {
  const env = { MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "mail", MISSIVE_LABEL_MIA_INBOX_ID: "demos" };
  for (const [fromEmail, subject, body] of [
    ["calendar-notification@google.com", "Updated invitation: Test Agent", "Test Agent has declined this invitation."],
    ["notifications@calendly.com", "Reconfirmed: Test Agent", "This event has been canceled."],
    ["notifications@calendly.com", "Confirmation for Test Agent", "Event status: Cancelled"],
    ["calendar-notification@google.com", "Updated invitation: Test Agent", "Test Agent declined."],
    ["calendar-notification@google.com", "Accepted: Test Agent", "Invitee response: Declined"],
    [demo.email!, "Re: Accepted: Demo", "Sorry, I need to cancel."],
    [demo.email!, "Re: Updated invitation: Demo", "I decline the invitation."],
  ]) {
    const decision = await decide({ subject, body, fromName: null, fromEmail });
    assert.equal(decision.kind, "cancel", body);
    const row = emailRecord(email, decision, now)!;
    assert.deepEqual(emailLabelsFor(row, now, env), ["mail", "demos"]);
    assert.deepEqual(emailLabelsFor(row, new Date(+now + 24 * HOUR), env), []);
  }
});

test("calendar controls, quoted declines and another guest do not create work", async () => {
  const env = { MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "mail", MISSIVE_LABEL_MIA_INBOX_ID: "demos" };
  for (const subject of ["Updated invitation: Test Agent", "Reconfirmed: Test Agent"]) {
    for (const body of [
      "Need to cancel or reschedule? Click here.",
      "RSVP options: Accepted, Tentative, Declined",
      "Another Guest declined this invitation.",
      "Test Agent accepted this invitation.\nOn Monday morning Pat wrote:\nTest Agent declined this invitation.",
      "This event has not been canceled.",
    ]) {
      const decision = await decide({ subject, body, fromName: null, fromEmail: "calendar-notification@google.com" });
      const row = emailRecord(email, decision, now);
      assert.ok(!row || !emailLabelsFor(row, now, env).includes("demos"), body);
    }
  }
  assert.notEqual((await decide({ subject: "Re: Accepted: Demo", body: "Please cancel my subscription" })).kind, "cancel");
  const message = { subject: "Reconfirmed: Test Agent", body: "This event was cancelled.", fromEmail: "notifications@calendly.com" };
  assert.equal((await decide(message, { findBookedProspects: async () => [] })).action, "skip");
  assert.equal((await decide(message, { findClientByEmail: async e => e === demo.email ? { name: demo.name, email: e, reason: "paid" } : null })).action, "exclude_client");
});

test("the current question distinguishes attendance problems from routine confirmations", () => {
  for (const channel of ["email", "group", "direct"] as const) {
    const read = (text: string, previous?: string) => demoRelevance({ demo, channel, now, previous, text });
    assert.equal(read("No", "Can you still make it?"), "request");
    assert.equal(read("Yes", "Can you still make it?"), "reply");
    assert.equal(read("Sure", "Would you like to move our appointment?"), "request");
    assert.notEqual(read("Yes", "Should we reschedule? Did you get the link?"), "request");
    assert.notEqual(read("Thanks for rescheduling, see you then!"), "request");
  }
});

test("an old no-show and shared office number cannot identify a new change by themselves", () => {
  const prior = { ...demo, status: "no_show", demoDate: new Date(+now - 48 * HOUR) };
  const read = (text: string) => demoRelevance({ demo: prior, channel: "direct", now, text });
  assert.equal(read("Can we reschedule?"), "unrelated");
  assert.equal(read("Can we reschedule our demo?"), "request");
  assert.equal(chooseDemo([demo, { ...demo, key: "another", name: "Another Agent", email: null }], now), null);
});

test("a new human subject can contain the whole request, an inherited subject cannot", async () => {
  const msg = { subject: "Please cancel my demo", body: "", preview: "", fromEmail: demo.email };
  assert.equal((await decide(msg)).kind, "request");
  assert.notEqual((await decide({ ...msg, subject: "Re: " + msg.subject, body: "Thanks" })).kind, "request");
  assert.notEqual((await decide({ ...msg, references: ["earlier"], body: "Thanks" })).kind, "request");
  assert.notEqual((await decide({ ...msg, subject: "Cancel my subscription" })).kind, "request");
});

test("short answers may wait for a late booking without inventing scheduling context", async () => {
  const result = await decide({}, { findBookedProspects: async () => [] });
  assert.equal(result.action, "skip");
  assert.equal(retryableEmail(email, result), true);
  assert.equal(retryableEmail({ ...email, subject: "Hello" }, result), false);
});
