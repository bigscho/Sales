import assert from "node:assert/strict";
import test from "node:test";
import {
  collapsedChatStatus,
  formatConfirmStatus,
  formatRescheduleReason,
  OPEN_CHAT_TIMEOUT_MESSAGE,
  openChatFailureMessage,
  openChatReasonMessage,
  linkedMissiveThreadCount,
  sendblueCoverageLabel,
  shouldApplyThreadMatch,
  sidebarFetchSignal,
} from "./sidebar-labels";
import { groupLookupPhones, pickBookingForGroupPhones, resolveTextThreadProspectName } from "./group-booking";
import { humanizeProspectName } from "./prospect-name";

test("collapsed-row chatMsg error rendering and Open Chat timeout message", () => {
  assert.equal(
    collapsedChatStatus({ busy: false, message: "No text thread yet for this prospect" }),
    "No text thread yet for this prospect"
  );
  assert.equal(collapsedChatStatus({ busy: true, message: null }), "Looking up text thread…");
  assert.equal(openChatReasonMessage("no_sendblue_group"), "No text thread yet for this prospect");
  assert.equal(openChatFailureMessage({ name: "TimeoutError" }), OPEN_CHAT_TIMEOUT_MESSAGE);
  assert.equal(OPEN_CHAT_TIMEOUT_MESSAGE, "Still looking — try again");
});

test("out-of-order thread-match response is ignored on conversation switch", () => {
  assert.equal(shouldApplyThreadMatch(1, 2), false);
  assert.equal(shouldApplyThreadMatch(2, 2), true);
});

test("bookingForGroup matches via participants roster (fixing Unknown text thread)", () => {
  const phones = groupLookupPhones({
    prospectPhone: "+12109192134",
    participants: JSON.stringify(["+12109192134", "+16025550199", "+13137683591"]),
  });
  assert.deepEqual(phones, ["6025550199"]);
  const booking = pickBookingForGroupPhones(
    [
      {
        id: "b-denise",
        prospectName: "Denise Mellor",
        prospectEmail: "denise@example.com",
        prospectPhone: "6025550199",
        demoDate: new Date("2026-12-22T19:00:00.000Z"),
      },
    ],
    phones
  );
  assert.equal(booking?.prospectName, "Denise Mellor");
  assert.equal(
    resolveTextThreadProspectName({
      bookingName: booking?.prospectName,
      itemName: null,
      prospectPhone: booking?.prospectPhone,
    }),
    "Denise Mellor"
  );
  assert.equal(
    resolveTextThreadProspectName({
      bookingName: null,
      itemName: null,
      prospectPhone: "+12109192134",
      fallbackPhone: "+12109192134",
    }),
    "Text thread (210) 919-2134"
  );
  assert.notEqual(
    resolveTextThreadProspectName({ bookingName: null, itemName: "Unknown (text thread)" }),
    "Unknown (text thread)"
  );
});

test("raw rescheduleReason / confirmStatus values map to plain English labels", () => {
  assert.equal(formatRescheduleReason("calendly_cancel"), "Calendly canceled");
  assert.equal(formatRescheduleReason("keyword"), "Asked to reschedule by text");
  assert.equal(formatRescheduleReason("no_show"), "No-show");
  assert.equal(formatRescheduleReason("email"), "Emailed to reschedule");
  assert.equal(formatRescheduleReason("manual"), "Added manually");
  assert.equal(formatRescheduleReason("cancelled"), "Canceled");
  assert.equal(formatConfirmStatus("pending"), "Needs call");
  assert.equal(formatConfirmStatus("confirmed"), "Confirmed");
  assert.equal(formatConfirmStatus("reschedule_requested"), "Reschedule requested");
  assert.equal(formatConfirmStatus("cancelled"), "Canceled");
});

test("allison.whittaker humanizes to Allison Whittaker", () => {
  assert.equal(humanizeProspectName("allison.whittaker"), "Allison Whittaker");
  assert.equal(humanizeProspectName("allison.whittaker@outlook.com"), "Allison Whittaker");
});

test("SendBlue coverage helper is plain English", () => {
  assert.equal(sendblueCoverageLabel(6, 9), "6 of 9 have text threads linked");
});

test("Open Chat timeout is not applied to general sidebar API calls", () => {
  assert.equal(sidebarFetchSignal(), undefined);
  assert.equal(sidebarFetchSignal(0), undefined);
  const openChat = sidebarFetchSignal(10_000);
  assert.ok(openChat);
  assert.equal(openChat?.aborted, false);
});

test("Confirms linked-thread count only includes Missive conversation mappings", () => {
  assert.equal(
    linkedMissiveThreadCount([
      { conversationId: "conv-1" },
      { conversationId: null },
      { conversationId: "conv-2" },
    ]),
    2
  );
});
