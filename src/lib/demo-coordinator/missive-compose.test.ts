import assert from "node:assert/strict";
import test from "node:test";
import {
  MISSIVE_EMAIL_SUBJECT,
  missiveEmailComposeOptions,
  prospectEmailAddress,
  prospectMailtoUrl,
} from "./missive-compose";

test("compose payload pre-fills To with address and name, and never delivers", () => {
  const options = missiveEmailComposeOptions({
    email: " jane@example.com ",
    name: " Jane Doe ",
  });
  assert.deepEqual(options, {
    deliver: false,
    mailto: {
      to_fields: [{ address: "jane@example.com", name: "Jane Doe" }],
      subject: MISSIVE_EMAIL_SUBJECT,
    },
    to_fields: [{ address: "jane@example.com", name: "Jane Doe" }],
    subject: MISSIVE_EMAIL_SUBJECT,
  });
  assert.equal(options?.deliver, false);
  assert.equal("from_field" in (options ?? {}), false);
});

test("compose payload omits name when the prospect name is missing", () => {
  const options = missiveEmailComposeOptions({
    email: "jane@example.com",
    name: "  ",
  });
  assert.deepEqual(options?.mailto.to_fields, [{ address: "jane@example.com" }]);
  assert.deepEqual(options?.to_fields, [{ address: "jane@example.com" }]);
  assert.equal(options?.deliver, false);
});

test("compose payload is null when email is missing so Email stays disabled", () => {
  assert.equal(missiveEmailComposeOptions({ email: null, name: "Jane Doe" }), null);
  assert.equal(missiveEmailComposeOptions({ email: "", name: "Jane Doe" }), null);
  assert.equal(missiveEmailComposeOptions({ email: "   ", name: "Jane Doe" }), null);
  assert.equal(missiveEmailComposeOptions({ email: "not-an-email", name: "Jane Doe" }), null);
  assert.equal(prospectEmailAddress(null), null);
  assert.equal(prospectMailtoUrl(undefined), null);
});

test("mailto fallback URL includes the prospect address", () => {
  assert.equal(prospectMailtoUrl(" jane@example.com "), "mailto:jane@example.com");
});
