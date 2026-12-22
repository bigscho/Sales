import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanLeadName,
  formatInboundSenderName,
  formatSendblueSenderName,
  formatSendblueThreadTitle,
  looksLikeGroupId,
  looksLikePhoneNumber,
  pickLeadName,
} from "./thread-title";
import { teamPhoneDirectory } from "./team-phones";

test("thread title uses the lead full name, never a phone or group id", () => {
  assert.equal(formatSendblueThreadTitle("John Smith"), "John Smith · Demo");
  assert.equal(formatSendblueThreadTitle("+14258706396"), "SendBlue demo thread");
  assert.equal(formatSendblueThreadTitle("grp_abc123deadbeef00"), "SendBlue demo thread");
  assert.equal(formatSendblueThreadTitle(""), "SendBlue demo thread");
});

test("thread title includes demo time + closer and never falls back to raw phone numbers", () => {
  const title = formatSendblueThreadTitle("Mary Murray", {
    demoDate: "2026-12-22T19:30:00.000Z", // 2:30 PM ET
    closerName: "Matthew",
  });
  assert.equal(title, "Mary Murray · Demo Tue 2:30 PM · Matthew");
  assert.equal(title.includes("+1"), false);
  assert.equal(
    formatSendblueThreadTitle(null, { demoDate: "2026-12-22T19:30:00.000Z" }),
    "SendBlue demo thread"
  );
});

test("sender display name stays clean when the lead is known", () => {
  assert.equal(formatSendblueSenderName("Daysi Quiles"), "Daysi Quiles");
  assert.equal(formatSendblueSenderName("+13135551212"), "Prospect");
  assert.equal(formatSendblueSenderName(null), "Prospect");
});

test("inbound SendBlue text from a team number is not labeled with the prospect name", () => {
  const directory = teamPhoneDirectory({});
  assert.equal(
    formatInboundSenderName("+12109192134", {
      prospectName: "Mary Murray",
      prospectPhone: "+16023808735",
    }, directory),
    "Grassfed Team"
  );
  assert.equal(
    formatInboundSenderName("+16023808735", {
      prospectName: "Mary Murray",
      prospectPhone: "+16023808735",
    }, directory),
    "Mary Murray"
  );
  assert.equal(
    formatInboundSenderName("+13146069133", {
      prospectName: "Mary Murray",
      prospectPhone: "+16023808735",
    }, directory),
    "Grassfed Team"
  );
  assert.equal(
    formatInboundSenderName("+17742758299", {
      prospectName: "Mary Murray",
      prospectPhone: "+16023808735",
    }, directory),
    "Grassfed Team"
  );
  assert.equal(
    formatInboundSenderName("+16025550999", {
      prospectName: "Mary Murray",
      prospectPhone: "+16023808735",
    }, directory),
    "Mary Murray (group)"
  );
  assert.equal(
    formatInboundSenderName("+16025550999", {
      prospectName: null,
      prospectPhone: "+16023808735",
    }, directory),
    "Prospect"
  );
});

test("pickLeadName prefers booking/demo/contact names over phones", () => {
  assert.equal(pickLeadName("+15551234567", "Jane Doe", "ignored"), "Jane Doe");
  assert.equal(pickLeadName(null, "  ", "Alex Rivera"), "Alex Rivera");
  assert.equal(cleanLeadName("Unknown (text thread)"), null);
  assert.equal(looksLikePhoneNumber("(425) 870-6396"), true);
  assert.equal(looksLikeGroupId("sb-group:abc"), true);
});
