import assert from "node:assert/strict";
import test from "node:test";
import { decideEmailFilter, type EmailFilterLookups, type IncomingEmail } from "./email-filter";
import { isClearlyAboutDemo, isPromoText } from "./promo-filter";
import { catchUpMissedTexts } from "./bridge-catchup";
import { processSendblueForMissive, type BridgeDeps } from "./sendblue-bridge";

const lookups: EmailFilterLookups = {
  findClientByEmail: async () => null,
  findClientByName: async () => null,
  findBookedProspects: async () => [{ key: "demo", demoDate: new Date(Date.now() + 3600000), status: "pending", openRequest: false, name: "Jane Doe", email: "jane@example.com", phone: "4258706396" }],
};
const QUOTE =
  '\n\nOn Tue, Dec 29, 2026 at 11:03 AM Colin Schofield <colin@grsfd.ai> wrote:\nHey Jane, we didn\'t get to connect on your Grassfed demo recently. Reply "2027" and I\'ll send over the New Year specials.';

function mail(over: Partial<IncomingEmail> = {}): IncomingEmail {
  return {
    conversationId: "c1",
    messageId: "m1",
    fromEmail: "jane@example.com",
    fromName: "Jane Doe",
    toEmails: ["colin+ny2027@grsfd.co", "matthew@grsfd.co"],
    ccEmails: [],
    subject: "Re: 12 Main St, Boston, MA 02110",
    preview: "2027",
    body: "2027",
    headers: {},
    ...over,
  };
}
const decide = (over: Partial<IncomingEmail> = {}, l = lookups) =>
  decideEmailFilter(mail(over), l, { env: {}, classifyUnknown: async () => true });

test("promo replies from a booked prospect stay out of Demos", async () => {
  const cases: Partial<IncomingEmail>[] = [
    {},
    { toEmails: ["matthew@grsfd.co"], subject: "RE: your Grassfed 2027" },
    { toEmails: ["matthew@grsfd.co"], body: "No thanks" + QUOTE },
    { toEmails: ["matthew@grsfd.co"], headers: { "Delivered-To": "colin+ny2027@grsfd.co" } },
  ];
  for (const c of cases) assert.equal((await decide(c)).reason, "promo_reply");
});

test("a later reply in a promo thread stays out too", async () => {
  const later = { toEmails: ["matthew@grsfd.co"], body: "Sure!", references: ["<a@b>"] };
  assert.equal((await decide(later, { ...lookups, threadEvidence: async () => ({ promo: true }) })).reason, "promo_reply");
  assert.equal((await decide(later, { ...lookups, threadEvidence: async () => ({ promo: false, previous: "Are we still on for the demo?" }) })).action, "route_to_mia");
});

test("a promo reply clearly about the sender's booked demo still reaches Mia", async () => {
  const body = "I need to change our appt to 3:00 pm." + QUOTE;
  assert.equal((await decide({ body })).reason, "promo_reply_about_demo");
  const stranger = await decide({ body, fromEmail: "x@example.com", fromName: "Sam Roe" });
  assert.equal(stranger.reason, "promo_reply");
});

test("quoted text, signatures, and plain cancels are not about a demo", () => {
  assert.equal(isClearlyAboutDemo("2027\nOn Mon, Dec 28, 2026 Matthew wrote: can we reschedule?"), false);
  assert.equal(isClearlyAboutDemo("2027 From: Colin Subject: x\nwe can reschedule"), false);
  assert.equal(isClearlyAboutDemo("Not interested. Schedule an appointment with me"), false);
  assert.equal(isClearlyAboutDemo("I don't wish to continue. Please cancel."), false);
  assert.equal(isClearlyAboutDemo("Can we reschedule tomorrow's demo?"), true);
  assert.equal(isClearlyAboutDemo("I can’t make it today"), true);
});

test("GHL alerts stay out even when they name a booked prospect", async () => {
  const d = await decide({
    fromEmail: "team+x.com@mail.msgsndrlb.com",
    fromName: "grsfd ai",
    toEmails: ["admin@grassfed.tech"],
    subject: "New Lead",
    body: "Name: Jane Doe",
  });
  assert.equal(d.reason, "ghl_notification");
});

test("a Grassfed promo subject without the word your is still promo", async () => {
  const d = await decide({ toEmails: ["matthew@grsfd.co"], subject: "Re: Grassfed 2027", body: "Got it, happy new year" });
  assert.equal(d.reason, "promo_reply");
});

test("SendBlue bridge and catch-up skip promo texts", async () => {
  const promo = "Hey Jane, Matthew with Grassfed here. We're doing a New Year's special for a select group of Grassfed agents.";
  assert.equal(isPromoText(promo), true);
  assert.equal(isPromoText("Let's talk after the new year"), false);
  const now = new Date("2026-12-29T16:00:00Z");
  const posted: string[] = [];
  const bridge: BridgeDeps = {
    enabled: () => true,
    now: () => now,
    route: async (_id, message) => message.is_outbound ? "context" : "reply",
    isDemoLinked: async () => true,
    isUpcomingDemo: async () => true,
    db: {
      findOutboundByHandle: async () => null,
      findRecentOutboundByContent: async () => null,
      backfillOutboundHandle: async () => {},
      claimForwarded: async () => "claimed",
      releaseForwarded: async () => {},
      upsertConversation: async () => ({ missiveConversationId: "c1" }),
      saveConversationId: async () => {},
    },
    threadMeta: async () => ({ fromName: "Jane", subject: "Jane", labelIds: [] }),
    post: async (o) => (posted.push(o.externalId), { ok: true, status: 201, conversationId: "c1" }),
    onRescheduleIntent: async () => {},
  };
  const msg = { group_id: "g1", message_handle: "h1", date_sent: "2026-12-29T15:00:00Z", content: promo };
  assert.equal((await processSendblueForMissive(msg, { internal: false }, bridge)).action, "promo_skipped");
  const res = await catchUpMissedTexts(
    {
      now: () => now,
      listMessages: async () => [msg, { ...msg, message_handle: "h2", content: "See you at 3" }],
      alreadyForwarded: async () => new Set<string>(),
      ensureGroup: async () => false,
      bridge,
    },
    { since: new Date("2026-12-28T00:00:00Z") }
  );
  assert.equal(res.skipped, 1);
  assert.deepEqual(posted, ["h2"]);
});
