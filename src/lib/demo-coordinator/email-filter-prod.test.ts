import assert from "node:assert/strict";
import test from "node:test";
import { parseIncomingEmailPayload, type IncomingEmail } from "./email-filter";
import { enrichEmailFromMissive, type EnrichEmailDeps } from "./email-filter-prod";

function stubEmail(over: Partial<IncomingEmail> = {}): IncomingEmail {
  return {
    conversationId: "c1",
    messageId: null,
    fromEmail: null,
    fromName: null,
    toEmails: [],
    ccEmails: [],
    subject: "",
    preview: "",
    body: "",
    headers: {},
    ...over,
  };
}

test("conversation-only payloads fetch the latest Missive message before classification", async () => {
  const parsed = parseIncomingEmailPayload({
    rule: { type: "incoming_email" },
    conversation: { id: "c-only", subject: "Thread" },
  });
  assert.ok(parsed);
  const calls: string[] = [];
  const deps: EnrichEmailDeps = {
    async listConversationMessages(conversationId) {
      calls.push(`list:${conversationId}`);
      return [{ id: "m-latest" }, { id: "m-older" }];
    },
    async getMessage(messageId) {
      calls.push(`get:${messageId}`);
      return {
        id: messageId,
        subject: "Canceled: Debra Carpluk",
        preview: "Debra canceled",
        body: "<p>Debra Carpluk canceled via Calendly.</p>",
        type: "email",
        from_field: { name: "Calendly", address: "notifications@calendly.com" },
        to_fields: [{ address: "colin@grsfd.co" }],
        cc_fields: [{ address: "matthew@grsfd.co" }],
      };
    },
  };
  const enriched = await enrichEmailFromMissive(parsed!, deps);
  assert.deepEqual(calls, ["list:c-only", "get:m-latest"]);
  assert.equal(enriched.messageId, "m-latest");
  assert.equal(enriched.fromEmail, "notifications@calendly.com");
  assert.equal(enriched.fromName, "Calendly");
  assert.deepEqual(enriched.toEmails, ["colin@grsfd.co"]);
  assert.deepEqual(enriched.ccEmails, ["matthew@grsfd.co"]);
  assert.equal(enriched.subject, "Canceled: Debra Carpluk");
  assert.match(enriched.body, /Debra Carpluk canceled/);
  assert.equal(enriched.preview, "Debra canceled");
});

test("partial webhook fields are filled from the fetched Missive message", async () => {
  const deps: EnrichEmailDeps = {
    async listConversationMessages() {
      throw new Error("should not list when messageId is present");
    },
    async getMessage(messageId) {
      assert.equal(messageId, "m-partial");
      return {
        id: "m-partial",
        subject: "Declined: Rich Gailey",
        preview: "Rich Gailey declined this invitation.",
        body: "<p>Rich Gailey declined.</p>",
        from_field: { name: "Google Calendar", address: "calendar-notification@google.com" },
        to_fields: [{ address: "admin@grassfed.tech" }],
        cc_fields: [],
      };
    },
  };
  const enriched = await enrichEmailFromMissive(
    stubEmail({
      messageId: "m-partial",
      fromEmail: null,
      toEmails: [],
      subject: "",
      preview: "",
    }),
    deps
  );
  assert.equal(enriched.fromEmail, "calendar-notification@google.com");
  assert.deepEqual(enriched.toEmails, ["admin@grassfed.tech"]);
  assert.equal(enriched.subject, "Declined: Rich Gailey");
  assert.equal(enriched.preview, "Rich Gailey declined this invitation.");
  assert.match(enriched.body, /Rich Gailey declined/);
});

test("enrichment keeps webhook fields when they are already present", async () => {
  const deps: EnrichEmailDeps = {
    async listConversationMessages() {
      return [];
    },
    async getMessage() {
      return {
        id: "m1",
        subject: "Fetched subject",
        preview: "Fetched preview",
        body: "<p>Fetched body</p>",
        from_field: { name: "Other", address: "other@example.com" },
        to_fields: [{ address: "other-to@example.com" }],
        cc_fields: [{ address: "other-cc@example.com" }],
      };
    },
  };
  const enriched = await enrichEmailFromMissive(
    stubEmail({
      messageId: "m1",
      fromEmail: "jane@example.com",
      fromName: "Jane Doe",
      toEmails: ["colin@grsfd.co"],
      ccEmails: ["matthew@grsfd.co"],
      subject: "Webhook subject",
      preview: "Webhook preview",
    }),
    deps
  );
  assert.equal(enriched.fromEmail, "jane@example.com");
  assert.equal(enriched.fromName, "Jane Doe");
  assert.deepEqual(enriched.toEmails, ["colin@grsfd.co"]);
  assert.deepEqual(enriched.ccEmails, ["matthew@grsfd.co"]);
  assert.equal(enriched.subject, "Webhook subject");
  assert.equal(enriched.preview, "Webhook preview");
  assert.match(enriched.body, /Fetched body/);
});
