import assert from "node:assert/strict";
import test from "node:test";
import {
  CALENDLY_EXTERNAL_ID_MAX_WAIT_MS,
  CALENDLY_EXTERNAL_ID_RETRY_DELAYS_MS,
  resolveCalendlyGoogleEventId,
  type CalendlyScheduledEventFetch,
} from "./calendly-google-event-id";

test("an external id already on the webhook is kept and Calendly is not called again", async () => {
  let calls = 0;
  const fetchEvent: CalendlyScheduledEventFetch = async () => {
    calls++;
    return { ok: true, externalId: "should-not-be-used" };
  };
  const id = await resolveCalendlyGoogleEventId({
    initialExternalId: "o2mtu2ltkemj7j5qb9haq3lprc",
    eventUri: "https://api.calendly.com/scheduled_events/abc",
    tokenConfigured: true,
    fetchEvent,
    sleep: async () => {},
  });
  assert.equal(id, "o2mtu2ltkemj7j5qb9haq3lprc");
  assert.equal(calls, 0);
});

test("a null external id is re-fetched until Calendly returns one", async () => {
  const seen: string[] = [];
  let calls = 0;
  const fetchEvent: CalendlyScheduledEventFetch = async (uri) => {
    calls++;
    seen.push(uri);
    if (calls < 2) return { ok: true, externalId: null };
    return { ok: true, externalId: "o2mtu2ltkemj7j5qb9haq3lprc" };
  };
  const slept: number[] = [];
  const id = await resolveCalendlyGoogleEventId({
    initialExternalId: null,
    eventUri: "https://api.calendly.com/scheduled_events/abc",
    tokenConfigured: true,
    fetchEvent,
    sleep: async (ms) => {
      slept.push(ms);
    },
    delaysMs: [400, 800, 1200],
    maxWaitMs: 2500,
  });
  assert.equal(id, "o2mtu2ltkemj7j5qb9haq3lprc");
  assert.equal(calls, 2);
  assert.deepEqual(slept, [400, 800]);
  assert.deepEqual(seen, [
    "https://api.calendly.com/scheduled_events/abc",
    "https://api.calendly.com/scheduled_events/abc",
  ]);
});

test("still-null responses and thrown fetches leave the id null", async () => {
  let calls = 0;
  const fetchEvent: CalendlyScheduledEventFetch = async () => {
    calls++;
    if (calls === 1) throw new Error("calendly down");
    return { ok: false, externalId: null };
  };
  const id = await resolveCalendlyGoogleEventId({
    initialExternalId: "  ",
    eventUri: "https://api.calendly.com/scheduled_events/abc",
    tokenConfigured: true,
    fetchEvent,
    sleep: async () => {},
    delaysMs: [10, 10],
    maxWaitMs: 2500,
  });
  assert.equal(id, null);
  assert.equal(calls, 2);
});

test("no token or no scheduled-event URI does not call Calendly", async () => {
  let calls = 0;
  const fetchEvent: CalendlyScheduledEventFetch = async () => {
    calls++;
    return { ok: true, externalId: "id" };
  };
  const noToken = await resolveCalendlyGoogleEventId({
    initialExternalId: null,
    eventUri: "https://api.calendly.com/scheduled_events/abc",
    tokenConfigured: false,
    fetchEvent,
  });
  const noUri = await resolveCalendlyGoogleEventId({
    initialExternalId: null,
    eventUri: null,
    tokenConfigured: true,
    fetchEvent,
  });
  assert.equal(noToken, null);
  assert.equal(noUri, null);
  assert.equal(calls, 0);
});

test("retry sleeps stay inside the webhook budget", async () => {
  const slept: number[] = [];
  let calls = 0;
  await resolveCalendlyGoogleEventId({
    initialExternalId: null,
    eventUri: "https://api.calendly.com/scheduled_events/abc",
    tokenConfigured: true,
    fetchEvent: async () => {
      calls++;
      return { ok: true, externalId: null };
    },
    sleep: async (ms) => {
      slept.push(ms);
    },
    delaysMs: [1000, 1000, 1000],
    maxWaitMs: 1500,
  });
  assert.deepEqual(slept, [1000, 500]);
  assert.equal(calls, 2);
  assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 1500);
});

test("the production retry budget is a few seconds, not a Vercel timeout", () => {
  const total = CALENDLY_EXTERNAL_ID_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  assert.equal(total, 2400);
  assert.ok(total <= CALENDLY_EXTERNAL_ID_MAX_WAIT_MS);
  assert.ok(CALENDLY_EXTERNAL_ID_MAX_WAIT_MS <= 3000);
});
