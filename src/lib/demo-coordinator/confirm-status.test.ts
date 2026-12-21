import assert from "node:assert/strict";
import test from "node:test";
import {
  canApplyConfirmStatusPatch,
  coordinatorConfirmStatus,
  inviteHint,
  isMiaConfirmed,
} from "./confirm-status";

test("calendar RSVP accepted never becomes Confirmed", () => {
  assert.equal(
    coordinatorConfirmStatus({
      storedConfirmStatus: "pending",
      inviteStatus: "accepted",
    }),
    "pending"
  );
  assert.equal(isMiaConfirmed("pending"), false);
});

test("Calendly confirmed/active status never becomes Confirmed", () => {
  assert.equal(
    coordinatorConfirmStatus({
      storedConfirmStatus: "pending",
      calendlyStatus: "active",
      demoStatus: "pending",
    }),
    "pending"
  );
});

test("inbound text replies never become Confirmed", () => {
  assert.equal(
    coordinatorConfirmStatus({
      storedConfirmStatus: "no_answer",
      inboundText: "confirmed, see you then!",
    }),
    "no_answer"
  );
});

test("only stored Mia confirmation counts as Confirmed", () => {
  assert.equal(
    coordinatorConfirmStatus({ storedConfirmStatus: "confirmed", inviteStatus: "needsAction" }),
    "confirmed"
  );
  assert.equal(isMiaConfirmed("confirmed"), true);
});

test("PATCH rejects auto-confirm sources and allows Mia's sidebar action", () => {
  assert.deepEqual(
    canApplyConfirmStatusPatch({ nextStatus: "confirmed", source: "gcal" }),
    { ok: false, error: "auto_confirm_forbidden" }
  );
  assert.deepEqual(
    canApplyConfirmStatusPatch({ nextStatus: "confirmed", source: "sendblue" }),
    { ok: false, error: "auto_confirm_forbidden" }
  );
  assert.deepEqual(
    canApplyConfirmStatusPatch({ nextStatus: "confirmed", source: "calendly" }),
    { ok: false, error: "auto_confirm_forbidden" }
  );
  assert.deepEqual(
    canApplyConfirmStatusPatch({ nextStatus: "confirmed", source: "sidebar" }),
    { ok: true }
  );
});

test("invite accepted is only a subtle hint, never Confirmed", () => {
  assert.equal(inviteHint("accepted"), "Calendar invite accepted");
  assert.equal(inviteHint("declined"), "Calendar invite declined");
  assert.equal(inviteHint(null), null);
});
