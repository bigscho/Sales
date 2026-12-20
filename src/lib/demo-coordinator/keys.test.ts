import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalSourceKey,
  formatPhoneDisplay,
  normalizeEmailLower,
  normalizePhone10,
  parseSourceKey,
  telHref,
} from "./keys";

test("key priority: booking > calendly > gcal > sendblue > manual", () => {
  const all = {
    bookingId: "b1",
    calendlyEventUuid: "uuid1",
    gcalEventId: "g1",
    sendblueGroupId: "grp1",
    manualUuid: "m1",
  };
  assert.equal(canonicalSourceKey(all), "booking:b1");
  assert.equal(canonicalSourceKey({ ...all, bookingId: null }), "calendly:uuid1");
  assert.equal(
    canonicalSourceKey({ ...all, bookingId: null, calendlyEventUuid: null }),
    "gcal:g1"
  );
  assert.equal(
    canonicalSourceKey({ ...all, bookingId: null, calendlyEventUuid: null, gcalEventId: null }),
    "sendblue:grp1"
  );
  assert.equal(
    canonicalSourceKey({ manualUuid: "m1" }),
    "manual:m1"
  );
  assert.throws(() => canonicalSourceKey({}));
});

test("parseSourceKey round-trips", () => {
  assert.deepEqual(parseSourceKey("booking:b1"), { kind: "booking", id: "b1" });
  assert.deepEqual(parseSourceKey("calendly:a:b"), { kind: "calendly", id: "a:b" });
  assert.equal(parseSourceKey("garbage"), null);
});

test("phone formats normalize identically", () => {
  const expected = "3135550100";
  assert.equal(normalizePhone10("(313) 555-0100"), expected);
  assert.equal(normalizePhone10(13135550100), expected);
  assert.equal(normalizePhone10("+1 313-555-0100"), expected);
  assert.equal(normalizePhone10("1-313-555-0100"), expected);
});

test("short or missing phones normalize to null", () => {
  assert.equal(normalizePhone10("555-0100"), null);
  assert.equal(normalizePhone10(""), null);
  assert.equal(normalizePhone10(null), null);
  assert.equal(normalizePhone10(undefined), null);
});

test("telHref builds +1 E.164 links and disables on short/missing values", () => {
  assert.equal(telHref("(313) 555-0100"), "tel:+13135550100");
  assert.equal(telHref("+1 313-555-0100"), "tel:+13135550100");
  assert.equal(telHref("0100"), null);
  assert.equal(telHref("prospect@example.com"), null);
  assert.equal(telHref(null), null);
});

test("formatPhoneDisplay renders (xxx) xxx-xxxx or null", () => {
  assert.equal(formatPhoneDisplay("+17178917147"), "(717) 891-7147");
  assert.equal(formatPhoneDisplay("717891"), null);
});

test("emails trim and lowercase; non-emails become null", () => {
  assert.equal(normalizeEmailLower("  Jane.Doe@Example.COM "), "jane.doe@example.com");
  assert.equal(normalizeEmailLower("not-an-email"), null);
  assert.equal(normalizeEmailLower("   "), null);
  assert.equal(normalizeEmailLower(null), null);
});
