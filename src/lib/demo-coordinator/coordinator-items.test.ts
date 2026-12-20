import assert from "node:assert/strict";
import test from "node:test";
import { shouldQueueCalendlyCancel, withSource } from "./coordinator-items";

test("true cancel with no other active demo queues", () => {
  assert.equal(
    shouldQueueCalendlyCancel({ rescheduled: false, hasOtherActiveDemoSoon: false }),
    true
  );
});

test("reschedule-cancel never queues (the paired created event keeps it alive)", () => {
  assert.equal(
    shouldQueueCalendlyCancel({ rescheduled: true, hasOtherActiveDemoSoon: false }),
    false
  );
  assert.equal(
    shouldQueueCalendlyCancel({ rescheduled: true, hasOtherActiveDemoSoon: true }),
    false
  );
});

test("cancel with another active demo in the window does not queue", () => {
  assert.equal(
    shouldQueueCalendlyCancel({ rescheduled: false, hasOtherActiveDemoSoon: true }),
    false
  );
});

test("withSource appends once and preserves order", () => {
  assert.deepEqual(withSource(undefined, "calendly"), ["calendly"]);
  assert.deepEqual(withSource(["text"], "calendly"), ["text", "calendly"]);
  assert.deepEqual(withSource(["text", "calendly"], "calendly"), ["text", "calendly"]);
});
