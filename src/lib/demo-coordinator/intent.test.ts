import assert from "node:assert/strict";
import test from "node:test";
import { detectRescheduleIntent } from "./intent";

test("cancel phrases detect as cancel", () => {
  assert.equal(detectRescheduleIntent("I need to cancel"), "cancel");
  assert.equal(detectRescheduleIntent("sorry, cancelled on my end"), "cancel");

  assert.equal(detectRescheduleIntent("I'm not going to make it today"), "cancel");
  assert.equal(detectRescheduleIntent("won't be able to make our call"), "cancel");
  assert.equal(detectRescheduleIntent("wont be able to make it"), "cancel");
});

test("reschedule phrases detect as reschedule", () => {
  assert.equal(detectRescheduleIntent("can we reschedule?"), "reschedule");
  assert.equal(detectRescheduleIntent("rescheduling for next week"), "reschedule");
  assert.equal(detectRescheduleIntent("need to postpone"), "reschedule");
  assert.equal(detectRescheduleIntent("can we push back an hour"), "reschedule");
  assert.equal(detectRescheduleIntent("can we move the call to 3?"), "reschedule");
  assert.equal(detectRescheduleIntent("have to move our demo"), "reschedule");
  assert.equal(detectRescheduleIntent("can't make it today"), "reschedule");
  assert.equal(detectRescheduleIntent("cant make the 2pm"), "reschedule");
  assert.equal(detectRescheduleIntent("I cannot make our time"), "reschedule");
  assert.equal(detectRescheduleIntent("need to change our time"), "reschedule");
  assert.equal(detectRescheduleIntent("is there a different time that works"), "reschedule");
  assert.equal(detectRescheduleIntent("can we find another time"), "reschedule");
});

test("explicit negatives return null", () => {
  assert.equal(detectRescheduleIntent("running late, be there in 5"), null);
  assert.equal(detectRescheduleIntent("confirmed!"), null);
  assert.equal(detectRescheduleIntent("we canceled the listing"), null);
  assert.equal(detectRescheduleIntent("I need to change my address"), null);
  assert.equal(detectRescheduleIntent("Can you change the phone number?"), null);
  assert.equal(detectRescheduleIntent("looking forward to it"), null);
  assert.equal(detectRescheduleIntent("can't wait"), null);
  assert.equal(detectRescheduleIntent("see you then"), null);
});

test("running late PAIRED with a move word still detects", () => {
  assert.equal(detectRescheduleIntent("running late — can we push back 30 min?"), "reschedule");
});

test("cancel wins when both appear", () => {
  assert.equal(detectRescheduleIntent("cancel — or maybe reschedule?"), "cancel");
});

test("word boundaries: cancellation-policy chatter is not a cancel", () => {
  assert.equal(detectRescheduleIntent("what's your cancellation policy?"), null);
});

test("empty / non-string input returns null", () => {
  assert.equal(detectRescheduleIntent(""), null);
  assert.equal(detectRescheduleIntent("   "), null);
  assert.equal(detectRescheduleIntent(null), null);
  assert.equal(detectRescheduleIntent(undefined), null);
});

test("a changed slot or inability to attend requires work, completed changes do not", () => {
  for (const text of ["I’m unable to join", "Tomorrow doesn’t work", "Can we move my appt?", "Can we meet earlier?", "I have a conflict"]) {
    assert.equal(detectRescheduleIntent(text), "reschedule", text);
  }
  for (const text of ["Thanks for rescheduling", "Thank you for canceling", "Don't cancel", "We already rebooked", "I canceled my subscription"]) {
    assert.equal(detectRescheduleIntent(text), null, text);
  }
  assert.equal(detectRescheduleIntent("Don't cancel, can we reschedule?"), "reschedule");
});
