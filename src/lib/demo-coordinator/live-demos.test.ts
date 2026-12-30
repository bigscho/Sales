import assert from "node:assert/strict";
import test from "node:test";
import { canonicalSourceKey } from "./keys";
import {
  closerLabelFor,
  dedupeGcalAcrossCalendars,
  displayProspectName,
  dropMovedStoredRows,
  flagSameDayDuplicates,
  groupFor,
  isNonDemoMeetingText,
  keepCalendlyEvent,
  keepDbOnlyDemo,
  keepGcalEvent,
  matchBooking,
  mergeCalendlyAndGcal,
  mergeSameDayDuplicateRows,
  type BookingRowLite,
  type CalendlySourceItem,
  type GcalSourceItem,
} from "./live-demos";

const calendly = (over: Partial<CalendlySourceItem> = {}): CalendlySourceItem => ({
  eventUuid: "uuid-1",
  eventName: "Grassfed Demo",
  startTime: "2026-12-21T19:00:00.000Z",
  externalId: null,
  hostEmail: "colin@grsfd.co",
  prospectName: "Daysi Quiles",
  prospectEmail: "daysi@example.com",
  prospectPhone: "+1 425-870-6396",
  prospectTimezone: "America/New_York",
  listingAddress: "123 Main St",
  bookedBy: null,
  ...over,
});

const gcal = (over: Partial<GcalSourceItem> = {}): GcalSourceItem => ({
  eventId: "gev1",
  calendarEmail: "colin@grsfd.co",
  summary: "Daysi Quiles and Colin Schofield",
  description: "Event Name\nGrassfed Demo",
  status: "confirmed",
  startTime: "2026-12-21T19:00:00.000Z",
  isAllDay: false,
  htmlLink: "https://calendar.google.com/event?eid=abc",
  isCalendly: true,
  ownerDeclined: false,
  externalAttendeeEmails: ["daysi@example.com"],
  prospectName: "Daysi Quiles",
  prospectEmail: "daysi@example.com",
  prospectPhone: null,
  bookedBy: null,
  ...over,
});

const booking = (over: Partial<BookingRowLite> = {}): BookingRowLite => ({
  id: "b1",
  prospectName: "Daysi Quiles",
  prospectEmail: "daysi@example.com",
  prospectPhone: "4258706396",
  prospectTimezone: null,
  listingAddress: null,
  googleEventId: null,
  calendarEventId: "calendly_uuid-1",
  demoDate: new Date("2026-12-21T19:00:00.000Z"),
  supersededAt: null,
  inviteStatus: null,
  createdAt: new Date("2026-12-18T10:00:00.000Z"),
  source: "calendly_webhook",
  demo: { status: "pending", closer: null },
  ...over,
});

// === Filters ===

test("Danielle's onboarding event is excluded by the Calendly filter", () => {
  assert.equal(keepCalendlyEvent("Grassfed: Onboarding (video call)"), false);
});

test("reconnect events are excluded even when isDemoEventType would keep them", () => {
  assert.equal(keepCalendlyEvent("Grassfed Reconnect"), false);
});

test("real demo event types are kept (including blank names)", () => {
  assert.equal(keepCalendlyEvent("Grassfed Demo"), true);
  assert.equal(keepCalendlyEvent("Grassfed Cold Email: Just Listed/Sold/Closed"), true);
  assert.equal(keepCalendlyEvent(null), true);
});

test("Jason Lande: direct GCal booking with an external attendee and demo keywords is kept", () => {
  const ev = gcal({
    eventId: "gev-lande",
    summary: "Call with Jason Lande",
    description: "",
    isCalendly: false,
    externalAttendeeEmails: ["jason@lande.com"],
  });
  assert.equal(keepGcalEvent(ev, new Set()), true);
});

test("non-Calendly GCal event without demo markers needs a gcal_sync booking match", () => {
  const ev = gcal({
    eventId: "gev-x",
    summary: "Lunch with Jason",
    description: "",
    isCalendly: false,
    externalAttendeeEmails: ["jason@lande.com"],
  });
  assert.equal(keepGcalEvent(ev, new Set()), false);
  assert.equal(keepGcalEvent(ev, new Set(["gev-x"])), true);
});

test("Your DealMachine Strategy Call - Talk to Sales is excluded", () => {
  const ev = gcal({
    eventId: "gev-dealmachine",
    summary: "Your DealMachine Strategy Call - Talk to Sales",
    description: "",
    isCalendly: false,
    externalAttendeeEmails: ["matt@dealmachine.com"],
    prospectName: "Your DealMachine Strategy Call - Talk to Sales",
    prospectEmail: "matt@dealmachine.com",
    prospectPhone: null,
  });
  assert.equal(isNonDemoMeetingText(ev.summary), true);
  assert.equal(keepGcalEvent(ev, new Set()), false);
  assert.equal(keepGcalEvent(ev, new Set(["gev-dealmachine"])), false);
  assert.equal(
    keepDbOnlyDemo({
      prospectName: "Your DealMachine Strategy Call - Talk to Sales",
      prospectPhone: null,
      prospectEmail: "matt@dealmachine.com",
    }),
    false
  );
});

test("Grassfed SDR Training kickoff is not a demo even with an external attendee", () => {
  const ev = gcal({
    eventId: "gev-sdr-training",
    summary: "Grassfed SDR Training — Day 1 Kickoff & Tech Onboarding",
    description: "",
    isCalendly: false,
    startTime: "2026-12-21T13:30:00.000Z", // 8:30 AM ET
    externalAttendeeEmails: ["trainee@example.com"],
    prospectName: "Grassfed SDR Training — Day 1 Kickoff & Tech Onboarding",
    prospectEmail: "trainee@example.com",
    internalAttendeeCount: 4,
  });
  assert.equal(isNonDemoMeetingText(ev.summary), true);
  assert.equal(keepGcalEvent(ev, new Set()), false);
  // A stale gcal_sync booking id must not resurrect an internal meeting.
  assert.equal(keepGcalEvent(ev, new Set(["gev-sdr-training"])), false);
  assert.equal(keepCalendlyEvent(ev.summary), false);
});

test("internal GCal meetings with operational titles stay off the coordinator list", () => {
  const titles = [
    "SDR interview — Alex",
    "Recruiting screen with Jordan",
    "Monday standup",
    "Team sync",
    "Colin / Matthew 1:1",
    "Payroll review",
    "Vendor billing call",
    "Legal review",
    "Podcast recording",
    "Sales coaching",
    "Internal onboarding",
  ];
  for (const summary of titles) {
    const ev = gcal({
      eventId: `gev-${summary}`,
      summary,
      description: "",
      isCalendly: false,
      externalAttendeeEmails: ["guest@example.com"],
    });
    assert.equal(keepGcalEvent(ev, new Set()), false, summary);
  }
});

test("Calendly-marked GCal copy of an onboarding event is dropped", () => {
  const ev = gcal({
    summary: "Danielle and Colin Schofield",
    description: "Event Name\nGrassfed: Onboarding (video call)",
    isCalendly: true,
  });
  assert.equal(keepGcalEvent(ev, new Set()), false);
});

test("crowded internal GCal meetings without demo markers are dropped", () => {
  const ev = gcal({
    eventId: "gev-allhands",
    summary: "Grassfed weekly meeting",
    description: "",
    isCalendly: false,
    externalAttendeeEmails: ["guest@example.com"],
    internalAttendeeCount: 5,
  });
  assert.equal(keepGcalEvent(ev, new Set()), false);
});

test("cancelled, Canceled:-renamed, all-day, declined, internal-only, reconnect events drop", () => {
  assert.equal(keepGcalEvent(gcal({ status: "cancelled" }), new Set()), false);
  assert.equal(keepGcalEvent(gcal({ summary: "Canceled: Daysi Quiles" }), new Set()), false);
  assert.equal(keepGcalEvent(gcal({ summary: "Cancelled: Daysi" }), new Set()), false);
  assert.equal(keepGcalEvent(gcal({ isAllDay: true, startTime: null }), new Set()), false);
  assert.equal(keepGcalEvent(gcal({ ownerDeclined: true }), new Set()), false);
  assert.equal(keepGcalEvent(gcal({ externalAttendeeEmails: [] }), new Set()), false);
  assert.equal(keepGcalEvent(gcal({ summary: "Grassfed Reconnect - Daysi" }), new Set()), false);
});

// === Dedupe & merge ===

test("same GCal event id across calendars counts once", () => {
  const twins = [
    gcal({ calendarEmail: "colin@grsfd.co" }),
    gcal({ calendarEmail: "admin@grassfed.tech" }),
  ];
  assert.equal(dedupeGcalAcrossCalendars(twins).length, 1);
});

test("Calendly event + its GCal copy dedupe via external_id", () => {
  const merged = mergeCalendlyAndGcal([calendly({ externalId: "gev1" })], [gcal()]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources, ["calendly", "gcal"]);
  assert.equal(merged[0].htmlLink, "https://calendar.google.com/event?eid=abc");
  assert.equal(merged[0].gcalEventId, "gev1");
});

test("merged live rows keep Calendly Booked by, then the GCal fallback", () => {
  const fromCalendly = mergeCalendlyAndGcal(
    [calendly({ externalId: "gev1", bookedBy: "SG" })],
    [gcal({ bookedBy: "Cal" })]
  );
  assert.equal(fromCalendly[0].bookedBy, "SG");
  const fromGcal = mergeCalendlyAndGcal(
    [calendly({ externalId: "gev1", bookedBy: null })],
    [gcal({ bookedBy: "Solomon Gerges" })]
  );
  assert.equal(fromGcal[0].bookedBy, "Solomon Gerges");
});

test("Calendly event + its GCal copy dedupe via email + 60s when external_id is missing", () => {
  const merged = mergeCalendlyAndGcal(
    [calendly({ externalId: null })],
    [gcal({ startTime: "2026-12-21T19:00:30.000Z" })]
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources, ["calendly", "gcal"]);
});

test("different prospects at the same time do NOT merge", () => {
  const merged = mergeCalendlyAndGcal(
    [calendly({ externalId: null })],
    [gcal({ eventId: "gev2", externalAttendeeEmails: ["other@x.com"], prospectEmail: "other@x.com", prospectName: "Other Person" })]
  );
  assert.equal(merged.length, 2);
});

test("DB-learned uuid→googleEventId map also dedupes", () => {
  const merged = mergeCalendlyAndGcal(
    [calendly({ externalId: null, prospectEmail: null })],
    [gcal()],
    new Map([["uuid-1", "gev1"]])
  );
  assert.equal(merged.length, 1);
});

// === DB matching (Daysi Quiles superseded case) ===

test("Daysi Quiles: superseded booking + active Calendly event → dbMismatch path", () => {
  const superseded = booking({ supersededAt: new Date("2026-12-20T00:00:00Z") });
  const { live, superseded: frozen } = matchBooking(
    {
      calendlyEventUuid: "uuid-1",
      gcalEventId: null,
      prospectEmail: "daysi@example.com",
      startTime: "2026-12-21T19:00:00.000Z",
    },
    [superseded]
  );
  assert.equal(frozen?.id, "b1");
  // Canonical key stays calendly:<uuid> — no live booking.
  assert.equal(
    canonicalSourceKey({ bookingId: live?.id ?? null, calendlyEventUuid: "uuid-1" }),
    "calendly:uuid-1"
  );
  assert.equal(live, null);
  // Group resolves via the superseded booking's id.
  const group = groupFor(
    [{ groupId: "grp9", bookingId: "b1", prospectPhone: null, participants: null, lastInboundAt: null }],
    [frozen!.id],
    null
  );
  assert.equal(group?.groupId, "grp9");
});

test("live booking wins over a superseded twin and keys as booking:<id>", () => {
  const rows = [
    booking({ id: "old", supersededAt: new Date() }),
    booking({ id: "new", calendarEventId: "calendly_uuid-1x", googleEventId: "gev1" }),
  ];
  const { live } = matchBooking(
    {
      calendlyEventUuid: "uuid-1x",
      gcalEventId: "gev1",
      prospectEmail: "daysi@example.com",
      startTime: "2026-12-21T19:00:00.000Z",
    },
    rows
  );
  assert.equal(live?.id, "new");
  assert.equal(canonicalSourceKey({ bookingId: live!.id }), "booking:new");
});

test("email match requires the start within 4 hours", () => {
  const { live } = matchBooking(
    {
      calendlyEventUuid: "other",
      gcalEventId: null,
      prospectEmail: "daysi@example.com",
      startTime: "2026-12-22T19:00:00.000Z", // next day
    },
    [booking()]
  );
  assert.equal(live, null);
});

// === Group matching across phone formats ===

test("groupFor matches formatted participants against digits-only phones", () => {
  const groups = [
    {
      groupId: "grpA",
      bookingId: null,
      prospectPhone: null,
      participants: JSON.stringify(["+1 425-870-6396", "+13137683591"]),
      lastInboundAt: null,
    },
  ];
  assert.equal(groupFor(groups, [], "4258706396")?.groupId, "grpA");
  assert.equal(groupFor(groups, [], "+14258706396")?.groupId, "grpA");
  assert.equal(groupFor(groups, [], "9999999999"), null);
  assert.equal(groupFor(groups, [], null), null);
});

test("groupFor prefers the booking link, then the most recently active phone match", () => {
  const groups = [
    {
      groupId: "stale",
      bookingId: null,
      prospectPhone: "4258706396",
      participants: null,
      lastInboundAt: new Date("2026-12-01T00:00:00Z"),
    },
    {
      groupId: "fresh",
      bookingId: null,
      prospectPhone: "4258706396",
      participants: null,
      lastInboundAt: new Date("2026-12-20T00:00:00Z"),
    },
    {
      groupId: "linked",
      bookingId: "b1",
      prospectPhone: null,
      participants: null,
      lastInboundAt: null,
    },
  ];
  assert.equal(groupFor(groups, ["b1"], "4258706396")?.groupId, "linked");
  assert.equal(groupFor(groups, [], "4258706396")?.groupId, "fresh");
});

// === Closer labels (test: colin@grassfed.tech must NEVER display as Colin) ===

test("shared calendars show Unassigned labels unless a closer is stored", () => {
  assert.deepEqual(closerLabelFor(null, "colin@grassfed.tech"), {
    closerName: null,
    calendarLabel: "Cold email calendar",
  });
  assert.deepEqual(closerLabelFor(null, "admin@grassfed.tech"), {
    closerName: null,
    calendarLabel: "Admin calendar",
  });
  assert.deepEqual(closerLabelFor("Matthew Schofield", "colin@grassfed.tech"), {
    closerName: "Matthew",
    calendarLabel: null,
  });
  assert.deepEqual(closerLabelFor(null, "colin@grsfd.co"), {
    closerName: "Colin",
    calendarLabel: null,
  });
  assert.deepEqual(closerLabelFor(null, "matthew@grsfd.co"), {
    closerName: "Matthew",
    calendarLabel: null,
  });
  assert.deepEqual(closerLabelFor(null, null), { closerName: null, calendarLabel: null });
});

// === Duplicates ===

test("same-day duplicate rows merge within 5 minutes and keep the richer row", () => {
  const calendly = {
    sourceKey: "calendly:456e1d42",
    bookingId: null,
    demoDate: "2026-12-21T19:30:00.000Z",
    prospectName: "Steve Likas",
    prospectEmail: "steve@example.com",
    prospectPhone: "3135550100",
    groupId: null,
    sources: ["calendly"],
  };
  const booking = {
    sourceKey: "booking:cmxrrvxf3",
    bookingId: "cmxrrvxf3",
    demoDate: "2026-12-21T19:32:00.000Z",
    prospectName: "Steve Likas",
    prospectEmail: "steve@example.com",
    prospectPhone: "+13135550100",
    groupId: "grp-steve",
    sources: ["db"],
  };
  const merged = mergeSameDayDuplicateRows([calendly, booking]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sourceKey, "booking:cmxrrvxf3");
});

test("moved-day stale saved rows are dropped (Steve Likas case)", () => {
  const stored = [
    {
      sourceKey: "booking:cmxrrvxf3",
      bookingId: "cmxrrvxf3",
      demoDate: "2026-12-21T19:30:00.000Z",
      prospectName: "Steve Likas",
      prospectEmail: "steve@example.com",
      prospectPhone: "3135550100",
      groupId: "grp-steve",
    },
    {
      sourceKey: "calendly:456e1d42",
      bookingId: null,
      demoDate: "2026-12-21T19:30:00.000Z",
      prospectName: "Steve Likas",
      prospectEmail: "steve@example.com",
      prospectPhone: null,
      groupId: null,
    },
  ];
  const kept = dropMovedStoredRows(stored, {
    listDateEt: "2026-12-21",
    bookingDayById: new Map([["cmxrrvxf3", "2026-12-22"]]),
    movedIdentities: [
      { email: "steve@example.com", phone: "3135550100", groupId: null, demoDateEt: "2026-12-22" },
    ],
  });
  assert.deepEqual(kept, []);
});

test("past bookings never drop today's saved card", () => {
  const stored = [
    {
      sourceKey: "booking:today-1",
      bookingId: "today-1",
      demoDate: "2026-12-22T19:30:00.000Z",
      prospectName: "Debra Carpluk",
      prospectEmail: "debra@example.com",
      prospectPhone: "3135550199",
      groupId: null,
    },
  ];
  const kept = dropMovedStoredRows(stored, {
    listDateEt: "2026-12-22",
    bookingDayById: new Map([["today-1", "2026-12-22"]]),
    movedIdentities: [
      { email: "debra@example.com", phone: "3135550199", groupId: null, demoDateEt: "2026-12-15" },
    ],
  });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sourceKey, "booking:today-1");
});

test("Calendly Q&A words in the description do not hide a real demo", () => {
  const ev = gcal({
    eventId: "gev-qa",
    summary: "Daysi Quiles and Colin Schofield",
    description: "Event Name\nGrassfed Demo\nPlease sync the listing content before our sales call.",
    isCalendly: true,
    externalAttendeeEmails: ["daysi@example.com"],
  });
  assert.equal(keepGcalEvent(ev, new Set()), true);
});

test("allison.whittaker humanizes to Allison Whittaker", () => {
  assert.equal(displayProspectName("allison.whittaker", null, "allison.whittaker@outlook.com"), "Allison Whittaker");
  assert.equal(
    displayProspectName("allison.whittaker", "Allison Whittaker", "allison.whittaker@outlook.com"),
    "Allison Whittaker"
  );
});

test("same-day duplicate flags by email or phone", () => {
  const a = { prospectEmail: "x@y.com", prospectPhone: null };
  const b = { prospectEmail: "X@Y.com", prospectPhone: null };
  const c = { prospectEmail: null, prospectPhone: "+1 313-555-0100" };
  const d = { prospectEmail: null, prospectPhone: "3135550100" };
  const e = { prospectEmail: "solo@z.com", prospectPhone: null };
  const flagged = flagSameDayDuplicates([a, b, c, d, e]);
  assert.equal(flagged.has(a), true);
  assert.equal(flagged.has(b), true);
  assert.equal(flagged.has(c), true);
  assert.equal(flagged.has(d), true);
  assert.equal(flagged.has(e), false);
});

test("ordinary introductions and generic calls cannot establish inbox eligibility", async () => {
  const { verifiedCalendarDemo } = await import("./live-demos");
  const intro = gcal({ summary: "Casey + Colin Intro", description: "", isCalendly: false });
  assert.equal(keepGcalEvent(intro, new Set()), false);
  assert.equal(verifiedCalendarDemo({ ...intro, summary: "Call with Casey" }), false);
  assert.equal(verifiedCalendarDemo({ ...intro, summary: "Grassfed Demo with Casey" }), true);
  assert.equal(verifiedCalendarDemo({ ...intro, summary: "Grassfed Demo", status: "tentative" }), false);
  assert.equal(verifiedCalendarDemo(gcal()), true);
});
