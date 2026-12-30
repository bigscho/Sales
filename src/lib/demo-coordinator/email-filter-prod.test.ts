import assert from "node:assert/strict";
import test from "node:test";
import {
  EMAIL_FILTER_ANTHROPIC_MODEL,
  emailFilterUsesAnthropic,
  parseIncomingEmailPayload,
  type IncomingEmail,
} from "./email-filter";
import { classifyUnknownEmail, enrichEmailFromMissive, priorEmailContext, type EnrichEmailDeps } from "./email-filter-prod";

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
      return [
        { id: "m-custom", type: "custom_text" },
        { id: "m-latest", type: "email" },
        { id: "m-older", type: "email" },
      ];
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

test("fetched from_field fills a partial payload and overrides no author fallback", async () => {
  const parsed = parseIncomingEmailPayload({
    conversation: {
      id: "c-partial",
      authors: [{ name: "Colin Schofield", address: "colin@grsfd.co" }],
    },
    latest_message: "m-partial",
  });
  assert.equal(parsed?.fromEmail, null);
  const deps: EnrichEmailDeps = {
    async listConversationMessages() {
      return [];
    },
    async getMessage() {
      return {
        id: "m-partial",
        subject: "Can we reschedule?",
        preview: "Tomorrow",
        body: "<p>Debra Carpluk</p>",
        type: "email",
        from_field: { name: "Debra Carpluk", address: "debra@example.com" },
        to_fields: [{ address: "colin@grsfd.co" }],
        cc_fields: [],
      };
    },
  };
  const enriched = await enrichEmailFromMissive(parsed!, deps);
  assert.equal(enriched.fromEmail, "debra@example.com");
  assert.equal(enriched.fromName, "Debra Carpluk");
  assert.notEqual(enriched.fromEmail, "colin@grsfd.co");
});

test("classifyUnknownEmail uses Haiku 4.5 for sk-ant keys and logs HTTP failures", async () => {
  assert.equal(emailFilterUsesAnthropic("sk-ant-api-key", {}), true);
  assert.equal(emailFilterUsesAnthropic("sk-openai", { ANTHROPIC_API_KEY: "sk-openai" }), true);
  assert.equal(emailFilterUsesAnthropic("sk-openai", {}), false);
  assert.equal(EMAIL_FILTER_ANTHROPIC_MODEL, "claude-haiku-4-5-20251001");

  const prev = globalThis.fetch;
  const logs: unknown[][] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { type: "not_found_error" } }), { status: 404 })) as typeof fetch;
  try {
    const verdict = await classifyUnknownEmail(
      {
        conversationId: "c",
        messageId: "m",
        fromEmail: "agent@example.com",
        fromName: "Agent",
        toEmails: ["colin@grsfd.co"],
        ccEmails: [],
        subject: "Demo?",
        preview: "Can we move it?",
        body: "",
        headers: {},
      },
      { MISSIVE_EMAIL_FILTER_AI_API_KEY: "sk-ant-test" } as unknown as NodeJS.ProcessEnv
    );
    assert.equal(verdict, null);
    const payload = logs[0]?.[1] as { status?: number; errorType?: string; provider?: string };
    assert.equal(payload?.status, 404);
    assert.equal(payload?.errorType, "not_found_error");
    assert.equal(payload?.provider, "anthropic");
  } finally {
    globalThis.fetch = prev;
    console.error = orig;
  }
});

test("a quoted HTML invitation cannot supply identity or cancellation evidence on either payload path", async () => {
  const html = '<blockquote>Jane Doe declined this invitation.<a href="https://calendly.com/app/scheduled_events?uuid=12345678-abcd-abcd-abcd-123456789012">Details</a></blockquote>';
  const preview = "Jane Doe declined this invitation.";
  const raw = parseIncomingEmailPayload({ conversation: { id: "c" }, latest_message: { id: "m", body: html, preview } });
  const fetched = await enrichEmailFromMissive(stubEmail({ messageId: "m", body: "old", preview }), {
    getMessage: async () => ({ body: html, preview }), listConversationMessages: async () => [],
  });
  for (const email of [raw, fetched]) {
    assert.equal(email?.body, "");
    assert.equal(email?.preview, "");
    assert.equal(email?.calendlyEventId, undefined);
  }
});

test("only an immediately preceding closer question from this Eastern day supplies action context", () => {
  const at = new Date("2026-12-30T05:05:00Z");
  const question = { id: "a", sender: "admin@grassfed.tech", recipients: ["Jane@Example.com"], type: "email",
    preview: "Could we reschedule to Friday?", delivered_at: +at / 1000 - 60 };
  const reply = stubEmail({ messageId: "b" });
  assert.equal(priorEmailContext([question], reply, at).previous, question.preview);
  const yesterday = priorEmailContext([{ ...question, delivered_at: +at / 1000 - 600 }], reply, at);
  assert.equal(yesterday.previous, undefined);
  assert.deepEqual(yesterday.recipients, ["jane@example.com"]);
  const answered = { ...question, id: "c", sender: "jane@example.com", delivered_at: +at / 1000 - 15 };
  assert.equal(priorEmailContext([answered, question], reply, at).previous, undefined);
  assert.equal(priorEmailContext([{ ...question, delivered_at: +at / 1000 + 15 }], reply, at).recipients, undefined);
});
