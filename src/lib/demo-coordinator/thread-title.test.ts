import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanLeadName,
  formatSendblueSenderName,
  formatSendblueThreadTitle,
  looksLikeGroupId,
  looksLikePhoneNumber,
  pickLeadName,
} from "./thread-title";

test("thread title uses the lead full name, never a phone or group id", () => {
  assert.equal(formatSendblueThreadTitle("John Smith"), "John Smith · Demo");
  assert.equal(formatSendblueThreadTitle("+14258706396"), null);
  assert.equal(formatSendblueThreadTitle("grp_abc123deadbeef00"), null);
  assert.equal(formatSendblueThreadTitle(""), null);
});

test("sender display name stays clean when the lead is known", () => {
  assert.equal(formatSendblueSenderName("Daysi Quiles"), "Daysi Quiles");
  assert.equal(formatSendblueSenderName("+13135551212"), "Prospect");
  assert.equal(formatSendblueSenderName(null), "Prospect");
});

test("pickLeadName prefers booking/demo/contact names over phones", () => {
  assert.equal(pickLeadName("+15551234567", "Jane Doe", "ignored"), "Jane Doe");
  assert.equal(pickLeadName(null, "  ", "Alex Rivera"), "Alex Rivera");
  assert.equal(cleanLeadName("Unknown (text thread)"), null);
  assert.equal(looksLikePhoneNumber("(425) 870-6396"), true);
  assert.equal(looksLikeGroupId("sb-group:abc"), true);
});
