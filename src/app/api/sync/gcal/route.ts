import { NextResponse } from "next/server";
import * as crypto from "crypto";
import { prisma } from "@/lib/db";
import { getWeekRange } from "@/lib/utils";
import { isSelfSourcedViaIdentity, LEAD_SOURCE_FED, LEAD_SOURCE_SELF } from "@/lib/lead-source";
import { resolveBookedByAttribution } from "@/lib/setter-match";
import {
  demoCalendarsForSync,
  eventBelongsToOtherDemoCalendar,
  isDemoEventType,
  type DemoCalendarSync,
} from "@/lib/demo-calendars";
import { CLOSER_SOURCE_CALENDAR } from "@/lib/closer-from-transcript";
import {
  gcalSyncLogUpdate,
  gcalSyncSucceeded,
  isCalendarNotSharedStatus,
  type CalendarNotShared,
} from "@/lib/gcal-sync-status";

// Google Calendar sync via service account
// Reads Calendly-booked events from the active closers' calendars,
// creates/updates bookings + demos, and detects reschedules.
// NOTE: each calendar must be shared with the service account
// (GOOGLE_SERVICE_ACCOUNT_EMAIL) or its sync 404s on every poll.

// Departed closers (Mark, Will 2026-09) must stay off this list — their
// calendars 404 on every poll once the account is gone.
// Shared calendars (admin, cold email) are polled so their bookings are
// ingested, but they do not provisional-credit a closer. A 403/404 means the
// calendar is not shared with the service account yet; that skip is recorded
// on SyncLog (partial when other calendars still sync) and does not abort
// the calendars that are readable.
const CALENDARS: DemoCalendarSync[] = demoCalendarsForSync();

const SCOPES = "https://www.googleapis.com/auth/calendar.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

// --- JWT / Auth helpers ---

function base64url(data: Buffer): string {
  return data.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildJwt(clientEmail: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: clientEmail,
    scope: SCOPES,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  };

  const segments = [
    base64url(Buffer.from(JSON.stringify(header))),
    base64url(Buffer.from(JSON.stringify(payload))),
  ];
  const signingInput = segments.join(".");

  const sign = crypto.createSign("RSA-SHA256");
  sign.update(signingInput);
  sign.end();
  const signature = sign.sign(privateKey);

  return `${signingInput}.${base64url(signature)}`;
}

async function getAccessToken(clientEmail: string, privateKey: string): Promise<string> {
  const jwt = buildJwt(clientEmail, privateKey);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed (${res.status}): ${text}`);
  }

  const data = await res.json();
  return data.access_token;
}

// --- Google Calendar types ---

interface GCalAttendee {
  email: string;
  displayName?: string;
  self?: boolean;
  responseStatus?: string;
}

interface GCalEvent {
  id: string;
  summary?: string;
  description?: string;
  status: string; // confirmed | tentative | cancelled
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: GCalAttendee[];
  organizer?: { email?: string; displayName?: string };
  recurringEventId?: string;
  created?: string;
  updated?: string;
}

// A demo appears on a calendar without belonging to it when someone is invited
// to shadow, or when a shared-calendar event is copied onto a personal one.
// The owning calendar (organizer) keeps the row. Personal calendars also skip
// a summary that names a different closer. Shared calendars do not use the
// summary: the cold-email calendar titles every event "and Colin Schofield".

// Resolve the actual booking event time from the GCal event metadata.
// Falls back to `updated` then `now` if `created` isn't available.
// An event edited/created in the last 2h is a live change worth acting on even
// if its start time has already passed; anything older with a past start is
// replayed history. 2h comfortably covers cron gaps and webhook retry windows.
function isFreshEdit(event: GCalEvent): boolean {
  const stamp = event.updated || event.created;
  if (!stamp) return false;
  return Date.now() - new Date(stamp).getTime() < 2 * 60 * 60 * 1000;
}

function getEventBookedAt(event: GCalEvent): Date {
  return new Date(event.created || event.updated || Date.now());
}

// --- Parsing helpers ---

function isCalendlyEvent(event: GCalEvent): boolean {
  const desc = event.description || "";
  const summary = event.summary || "";
  const text = `${desc} ${summary}`;
  return (
    text.includes("Calendly") ||
    text.includes("Grassfed Demo") ||
    text.includes("Booked by") ||
    // Calendly's description always has an "Event Name" line. The cold-email
    // calendar's bookings use that line and must not be dropped when the
    // footer word "Calendly" is missing.
    text.includes("Event Name")
  );
}

function parseSetterName(description: string): string | null {
  const match = description.match(/Booked by:\s*(.+)/i);
  const value = match?.[1]?.trim();
  return value || null;
}

// Pull the Calendly event-type label out of the description (first non-empty line after
// "Event Name"). Returns null if the description doesn't have this marker.
function parseEventTypeName(description: string): string | null {
  const match = description.match(/Event Name\s*\n\s*([^\n]+)/i);
  return match ? match[1].trim() : null;
}

function parsePhone(description: string): string | null {
  const match = description.match(/Phone Number:\s*(.+)/i);
  return match ? match[1].trim() : null;
}

function parseProspectName(summary: string): string {
  // Summaries are typically "Grassfed Demo - John Smith" or "John Smith and Colin Schofield"
  // Strip the closer's full name (first + last) from the summary
  const cleaned = summary
    .replace(/Grassfed Demo\s*[-:]\s*/i, "")
    .replace(/\s+and\s+(Colin|Will|Matthew|Mark)(\s+\w+)?\s*$/i, "")
    .trim();
  return cleaned || summary || "Unknown";
}

function externalAttendees(attendees: GCalAttendee[] | undefined, calendarOwner: string): GCalAttendee[] {
  if (!attendees) return [];
  return attendees.filter((a) => {
    const email = a.email?.toLowerCase();
    return (
      email &&
      !email.endsWith("@grsfd.co") &&
      !email.includes("calendly") &&
      email !== calendarOwner.toLowerCase()
    );
  });
}

function getProspectEmail(attendees: GCalAttendee[] | undefined, calendarOwner: string): string | null {
  return externalAttendees(attendees, calendarOwner)[0]?.email || null;
}

// Last 10 digits, or null when too short to be a real number. Phones arrive in
// mixed formats ("+1 425-870-6396" vs "4258706396") across the two channels.
function normalizePhoneDigits(p: string | null | undefined): string | null {
  if (!p) return null;
  const digits = String(p).replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

// Prospect-side RSVP for the invite. When the prospect added a partner, any external
// acceptance counts (the meeting is confirmed by someone on their side).
function getInviteStatus(attendees: GCalAttendee[] | undefined, calendarOwner: string): string | null {
  const external = externalAttendees(attendees, calendarOwner);
  if (external.length === 0) return null;
  const statuses = external.map((a) => a.responseStatus || "needsAction");
  for (const s of ["accepted", "tentative", "declined"]) {
    if (statuses.includes(s)) return s;
  }
  return "needsAction";
}

function getEventStart(event: GCalEvent): Date | null {
  const dt = event.start?.dateTime || event.start?.date;
  return dt ? new Date(dt) : null;
}

// Resolve the setter credited for a rebook event: most-recent setter parsed from the
// description wins; falls back to the previous row's setter. Never clears.
async function resolveRebookSetter(description: string, fallbackSetterId: string | null): Promise<string | null> {
  const incoming = parseSetterName(description);
  if (!incoming) return fallbackSetterId;
  // No auto-create on a rebook. A known alias that misses keeps the previous setter.
  const attributed = await resolveBookedByAttribution(incoming, { allowCreate: false });
  return attributed.setterId || fallbackSetterId;
}

type OldBookingForSplit = {
  id: string;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  setterId: string | null;
  calendarEventId: string | null;
  leadSource: string;
  demo: { id: string; status: string; closerId: string | null } | null;
};

// === IMMUTABLE-HISTORY MODEL ===
// A reschedule/rebook never moves a row to another week. The old row is frozen where
// it sits (supersededAt set; a still-pending demo is closed out as 'rescheduled';
// terminal outcomes showed/no_show/cancelled are untouchable) and a successor row is
// created for the new meeting, linked via rescheduledFromId.
async function supersedeAndCreate(opts: {
  old: OldBookingForSplit;
  newDemoDate: Date;
  newCalendarEventId: string | null;
  bookedAt: Date;
  setterId: string | null;
  closerId: string | null;
  closerSource: string | null;
  transferEventId?: boolean; // same GCal event dragged: successor takes over the event id
}): Promise<string> {
  const { start, end } = getWeekRange(opts.newDemoDate);
  const week = await prisma.week.upsert({
    where: { weekStart: start },
    create: { weekStart: start, weekEnd: end },
    update: {},
  });

  // Freeze old row (suffix its event id first if the successor takes it over)
  await prisma.booking.update({
    where: { id: opts.old.id },
    data: {
      supersededAt: new Date(),
      ...(opts.transferEventId && opts.old.calendarEventId
        ? { calendarEventId: `${opts.old.calendarEventId}_superseded_${opts.old.id}` }
        : {}),
    },
  });
  if (opts.old.demo && opts.old.demo.status === "pending") {
    await prisma.demo.update({
      where: { id: opts.old.demo.id },
      data: { status: "rescheduled", confirmedBy: "reschedule_split", confirmedAt: new Date() },
    });
  }

  const newEventId = opts.transferEventId ? opts.old.calendarEventId : opts.newCalendarEventId;
  // Google event id = the composite's prefix (<gcalid>_<Closer>); null for a
  // calendly_<uuid>-keyed id (the Calendly webhook re-stamps it on next contact).
  const successorGoogleId =
    newEventId && newEventId.includes("_") && !newEventId.startsWith("calendly_")
      ? newEventId.slice(0, newEventId.lastIndexOf("_"))
      : null;
  const successor = await prisma.booking.create({
    data: {
      weekId: week.id,
      prospectName: opts.old.prospectName,
      prospectEmail: opts.old.prospectEmail,
      prospectPhone: opts.old.prospectPhone,
      setterId: opts.setterId,
      bookedAt: opts.bookedAt,
      // supersedeAndCreate is only reached for a re-engagement after a TERMINAL outcome
      // (pending drags move in place, never here), so the successor is always a genuine
      // new booking event with a fresh bookedAt — it earns its own activity credit.
      isBookingEvent: true,
      demoDate: opts.newDemoDate,
      calendarEventId: newEventId,
      googleEventId: successorGoogleId,
      source: "gcal_sync",
      // Lead source is fixed at the ORIGINAL booking (§4.6) — reschedules inherit it.
      leadSource: opts.old.leadSource,
      rescheduledFromId: opts.old.id,
    },
  });
  await prisma.demo.create({
    data: {
      bookingId: successor.id,
      weekId: week.id,
      closerId: opts.closerId,
      closerSource: opts.closerId ? opts.closerSource : null,
    },
  });
  await prisma.auditLog.create({
    data: {
      entityType: "booking",
      entityId: opts.old.id,
      action: "gcal_sync_rescheduled_split",
      oldValue: JSON.stringify({ demoStatus: opts.old.demo?.status, setterId: opts.old.setterId }),
      newValue: JSON.stringify({ successorId: successor.id, demoDate: opts.newDemoDate, setterId: opts.setterId }),
      performedBy: "gcal_sync",
    },
  });
  return successor.id;
}

// --- Main sync logic ---

async function syncCalendar(
  calendar: DemoCalendarSync,
  accessToken: string
): Promise<{ new: number; updated: number; canceled: number; scanned: number; errors: string[]; skippedNotShared: CalendarNotShared | null }> {
  const calendarEmail = calendar.email;
  // idSuffix is only the composite-id key. Attribution uses provisionalCloserName.
  const closerName = calendar.idSuffix;
  const results = {
    new: 0,
    updated: 0,
    canceled: 0,
    scanned: 0,
    errors: [] as string[],
    skippedNotShared: null as CalendarNotShared | null,
  };

  const now = new Date();
  const timeMin = new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000).toISOString();
  // +90d window: reschedules to dates beyond 2 weeks out used to fall outside the sync
  // window, leaving the DB with a stale demoDate while GCal had moved on.
  const timeMax = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();

  // Fetch events (including cancelled ones via showDeleted)
  const allEvents: GCalEvent[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: "true",
      showDeleted: "true",
      maxResults: "250",
    });
    if (pageToken) params.set("pageToken", pageToken);

    const url = `${CALENDAR_API}/calendars/${encodeURIComponent(calendarEmail)}/events?${params}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!res.ok) {
      if (isCalendarNotSharedStatus(res.status)) {
        results.skippedNotShared = { email: calendarEmail, httpStatus: res.status };
        return results;
      }
      const text = await res.text();
      results.errors.push(`API error for ${calendarEmail}: ${res.status} ${text.slice(0, 200)}`);
      return results;
    }

    const data = await res.json();
    allEvents.push(...(data.items || []));
    pageToken = data.nextPageToken;
  } while (pageToken);

  // Provisional closer for a personal calendar only. The cold-email and admin
  // calendars leave closerId empty until a recording names Colin or Matthew.
  let closerId: string | null = null;
  if (calendar.provisionalCloserName) {
    const closer = await prisma.teamMember.findFirst({
      where: {
        name: { contains: calendar.provisionalCloserName, mode: "insensitive" },
        role: "closer",
        isActive: true,
      },
    });
    closerId = closer?.id || null;
  }
  const closerSource = closerId ? CLOSER_SOURCE_CALENDAR : null;

  for (const event of allEvents) {
    try {
      if (!isCalendlyEvent(event)) continue;

      // Shadow guard: this closer is only a guest on another closer's demo —
      // skip it or we duplicate the true host's booking under the wrong closer.
      if (eventBelongsToOtherDemoCalendar({
        organizerEmail: event.organizer?.email,
        summary: event.summary,
        calendarEmail,
      })) continue;

      // Reconnect (2nd call) events are Calendly-webhook-only (ReconnectSequence).
      // Belt-and-suspenders on the summary: isDemoEventType is permissive when
      // the description carries no "Event Name" line, and a Booking minted here
      // would contaminate the scoreboard/payroll/confirmations surfaces.
      if ((event.summary || "").toLowerCase().includes("reconnect")) continue;

      // Skip non-sales-demo event types (onboarding, launch calls, quick calls, etc.).
      // The calendly webhook filters these at line ~114 of webhooks/calendly/route.ts;
      // gcal_sync needs the same filter or non-demo events leak into the scoreboard.
      const eventTypeName = parseEventTypeName(event.description || "");
      if (!isDemoEventType(eventTypeName)) {
        await prisma.auditLog.create({
          data: {
            entityType: "booking",
            entityId: "n/a",
            action: "gcal_sync_non_demo_skipped",
            newValue: JSON.stringify({ eventType: eventTypeName, gcalEventId: event.id, closer: closerName }),
            performedBy: "gcal_sync",
          },
        });
        continue;
      }

      const compositeId = `${event.id}_${closerName}`;
      results.scanned++;

      // Skip dismissed events (manually deleted by user)
      // But if the event has been rescheduled to a future date and an active booking
      // exists for the same prospect email, un-dismiss it and let the sync process it.
      const dismissed = await prisma.dismissedEvent.findUnique({
        where: { calendarEventId: compositeId },
      });
      if (dismissed) {
        const eventStart = getEventStart(event);
        if (eventStart && eventStart.getTime() > Date.now() && event.status !== "cancelled") {
          const prospectEmail = getProspectEmail(event.attendees, calendarEmail);
          if (prospectEmail) {
            const activeBooking = await prisma.booking.findFirst({
              where: {
                prospectEmail: { equals: prospectEmail, mode: "insensitive" },
                supersededAt: null,
                demo: { status: { not: "cancelled" } },
              },
              include: { demo: true },
            });
            if (activeBooking) {
              // Active booking exists — un-dismiss so the event can be processed
              await prisma.dismissedEvent.delete({ where: { id: dismissed.id } });
              // Fall through to normal processing below
            } else {
              continue;
            }
          } else {
            continue;
          }
        } else {
          continue;
        }
      }

      // Handle cancelled events
      if (event.status === "cancelled") {
        const existing = await prisma.booking.findUnique({
          where: { calendarEventId: compositeId },
          include: { demo: true },
        });

        if (existing?.demo && existing.demo.status === "pending") {
          await prisma.demo.update({
            where: { id: existing.demo.id },
            data: {
              status: "cancelled",
              confirmedBy: "gcal_sync",
              confirmedAt: new Date(),
            },
          });
          results.canceled++;
        }
        continue;
      }

      // Calendly sometimes RENAMES the mirror event ("Canceled: <prospect> and
      // <closer>") instead of deleting it, leaving status "confirmed". Treat the
      // prefix as a cancellation: close out a pending row if one exists, and never
      // mint a new one from a canceled shell ("Canceled: Matthew Schofield"
      // phantom booking, 2026-09-14).
      if (/^cancell?ed:/i.test(event.summary || "")) {
        const canceledShell = await prisma.booking.findUnique({
          where: { calendarEventId: compositeId },
          include: { demo: true },
        });
        if (
          canceledShell?.demo &&
          canceledShell.demo.status === "pending" &&
          !canceledShell.supersededAt
        ) {
          await prisma.demo.update({
            where: { id: canceledShell.demo.id },
            data: { status: "cancelled", confirmedBy: "gcal_sync", confirmedAt: new Date() },
          });
          results.canceled++;
        }
        continue;
      }

      const eventStart = getEventStart(event);
      if (!eventStart) continue;

      const existing = await prisma.booking.findUnique({
        where: { calendarEventId: compositeId },
        include: { demo: true },
      });

      if (existing) {
        // Superseded rows are frozen history — their event id was intentionally left
        // behind (the live successor owns tracking). Never mutate them.
        if (existing.supersededAt) continue;

        // NOTE: do NOT re-attribute setter here. This branch fires on every cron poll for
        // already-known events; re-parsing the description would revert operator backfills.

        // Track the prospect's invite RSVP (accepted/declined/tentative/needsAction).
        const inviteStatus = getInviteStatus(event.attendees, calendarEmail);
        if (inviteStatus && inviteStatus !== existing.inviteStatus) {
          await prisma.booking.update({
            where: { id: existing.id },
            data: {
              inviteStatus,
              inviteStatusAt: new Date(),
              ...(inviteStatus === "accepted" && !existing.inviteAcceptedAt
                ? { inviteAcceptedAt: new Date() }
                : {}),
            },
          });
        }

        // Check for reschedule (time changed by more than 1 minute)
        const existingTime = existing.demoDate.getTime();
        const newTime = eventStart.getTime();

        if (Math.abs(existingTime - newTime) > 60000) {
          const isTerminal = !!existing.demo && ["showed", "no_show", "cancelled"].includes(existing.demo.status);

          if (isTerminal) {
            // The meeting already had an outcome (showed / no_show / cancelled) and the
            // SAME calendar event now points at a new time: someone dragged the invite to
            // schedule a follow-up or re-engage. The outcome is frozen in its week —
            // split off a successor that takes over the event id. Same setter keeps
            // credit (a drag carries no new "Booked by" signal).
            // A future new time is a real re-engagement. A PAST new time counts only
            // if the event was edited recently (a fresh "talk again at 3pm" drag);
            // a stale past-time diff is replayed history (cold-start scan of a newly
            // added calendar split 4 already-showed demos on 2026-09-11) — skip it.
            if (eventStart.getTime() <= Date.now() && !isFreshEdit(event)) continue;
            await supersedeAndCreate({
              old: existing,
              newDemoDate: eventStart,
              newCalendarEventId: null,
              bookedAt: getEventBookedAt({ ...event, created: event.updated || event.created }),
              setterId: existing.setterId,
              closerId,
              closerSource,
              transferEventId: true,
            });
            results.updated++;
            continue;
          }

          // Still pending — nothing has happened yet, so the row may follow the meeting
          // to its new date/week. DO NOT bump bookedAt: a drag is not a new booking
          // event, and activity credit stays in the week the booking was made.
          const { start, end } = getWeekRange(eventStart);
          const week = await prisma.week.upsert({
            where: { weekStart: start },
            create: { weekStart: start, weekEnd: end },
            update: {},
          });

          await prisma.booking.update({
            where: { id: existing.id },
            data: { demoDate: eventStart, weekId: week.id },
          });

          if (existing.demo) {
            await prisma.demo.update({
              where: { id: existing.demo.id },
              data: {
                weekId: week.id,
                // stale 'rescheduled' markers on a live row reset to pending
                ...(existing.demo.status !== "pending" ? {
                  status: "pending",
                  confirmedBy: null,
                  confirmedAt: null,
                } : {}),
              },
            });
          }

          await prisma.auditLog.create({
            data: {
              entityType: "booking",
              entityId: existing.id,
              action: "gcal_sync_rescheduled",
              oldValue: JSON.stringify({ demoDate: existing.demoDate }),
              newValue: JSON.stringify({ demoDate: eventStart }),
              performedBy: "gcal_sync",
            },
          });

          results.updated++;
        }
        continue;
      }

      // New event — but first check if it already exists via a different calendarEventId
      // (e.g., Calendly webhook created it with calendly_UUID format)
      const description = event.description || "";
      const summary = event.summary || "";

      const prospectName = parseProspectName(summary);
      const prospectEmail = getProspectEmail(event.attendees, calendarEmail);
      const prospectPhone = parsePhone(description);

      // Dedup: a row in the ±4h window matching by email, phone — or by name when
      // emails can't disqualify it — is the SAME meeting arriving via a second
      // channel. Superseded rows count too: a frozen no-show whose successor moved
      // to a new date still owns its original meeting time, and re-ingesting the
      // old event creates a phantom booking with backdated activity (26 phantoms
      // from the cold-start scan when Matthew's calendar was added 2026-09-11). Rules:
      //  - Compare against ALL external attendee emails, not just the first: a
      //    prospect who adds a guest puts the guest's email in the attendee list,
      //    and Google's ordering can surface the guest first (Douglas Harper
      //    2026-09-14 — duplicate row because only attendees[0] was checked).
      //  - NEVER name-match across CONFLICTING emails — two "John Smith"s with
      //    different emails are two people (same invariant as the Calendly webhook
      //    matcher; looser matching caused real merges there) — UNLESS the phone
      //    matches too: both channels capture the Calendly form phone, so same
      //    name + same phone survives typo'd/alias/guest emails. Phone alone
      //    never matches: office-mates share numbers (Rayburn/Luker, 2026-09-17).
      //  - NEVER attach this event's id to a live row whose demo is already
      //    terminal at a DIFFERENT time — that's a rebook, not the same meeting;
      //    fall through so the rebook path below can split it properly.
      //  - Tiebreak deterministically: email match beats phone match beats name
      //    match, live beats superseded, then oldest row.
      // Deterministic cross-channel dedup FIRST: if a live booking already carries
      // this Google event id (stamped by the Calendly webhook), it's the SAME
      // meeting. Adopt it into the composite-id namespace so status/RSVP updates keep
      // flowing, and never mint a duplicate. This is the reliable key the fuzzy
      // email/time match below only approximates (and misses → duplicate bookings).
      {
        const linked = await prisma.booking.findFirst({
          where: { googleEventId: event.id, supersededAt: null },
          include: { demo: true },
        });
        if (linked) {
          const sameTime = Math.abs(linked.demoDate.getTime() - eventStart.getTime()) <= 60_000;
          const linkedTerminal =
            !!linked.demo && ["showed", "no_show", "cancelled"].includes(linked.demo.status);
          if (!(linkedTerminal && !sameTime)) {
            if (linked.calendarEventId !== compositeId && !linked.calendarEventId?.startsWith(event.id)) {
              await prisma.booking.update({
                where: { id: linked.id },
                data: { calendarEventId: compositeId },
              });
            }
            continue;
          }
          // terminal link at a different time → a rebook; fall through to the rebook path
        }
      }

      const attendeeEmails = externalAttendees(event.attendees, calendarEmail)
        .map((a) => a.email!.toLowerCase());
      {
        const eventPhone = normalizePhoneDigits(prospectPhone);
        const windowStart = new Date(eventStart.getTime() - 4 * 60 * 60 * 1000);
        const windowEnd = new Date(eventStart.getTime() + 4 * 60 * 60 * 1000);
        const identityOr: object[] = [];
        if (attendeeEmails.length)
          identityOr.push({ prospectEmail: { in: attendeeEmails, mode: "insensitive" } });
        if (prospectName && prospectName !== "Unknown")
          identityOr.push({ prospectName: { equals: prospectName, mode: "insensitive" } });
        const candidates = identityOr.length
          ? await prisma.booking.findMany({
              where: { OR: identityOr, demoDate: { gte: windowStart, lte: windowEnd } },
              include: { demo: true },
              orderBy: { createdAt: "asc" },
            })
          : [];
        const emailMatches = (t: { prospectEmail: string | null }) =>
          !!t.prospectEmail && attendeeEmails.includes(t.prospectEmail.toLowerCase());
        const phoneMatches = (t: { prospectPhone: string | null }) =>
          !!eventPhone && normalizePhoneDigits(t.prospectPhone) === eventPhone;
        const nameMatches = (t: { prospectName: string }) =>
          !!prospectName && prospectName !== "Unknown" &&
          t.prospectName.toLowerCase() === prospectName.toLowerCase();
        const eligible = candidates.filter(
          (t) =>
            emailMatches(t) ||
            (nameMatches(t) &&
              (attendeeEmails.length === 0 || !t.prospectEmail || phoneMatches(t)))
        );
        const rank = (t: (typeof candidates)[number]) =>
          (emailMatches(t) ? 0 : phoneMatches(t) ? 2 : 4) + (t.supersededAt ? 1 : 0);
        eligible.sort((a, b) => rank(a) - rank(b));
        const twin = eligible[0] || null;
        if (twin) {
          // Frozen history already owns this meeting — never re-ingest it.
          if (twin.supersededAt) continue;
          const sameTime = Math.abs(twin.demoDate.getTime() - eventStart.getTime()) <= 60_000;
          const twinTerminal =
            !!twin.demo && ["showed", "no_show", "cancelled"].includes(twin.demo.status);
          if (!(twinTerminal && !sameTime)) {
            if (twin.calendarEventId !== compositeId && !twin.calendarEventId?.startsWith(event.id)) {
              await prisma.booking.update({
                where: { id: twin.id },
                // Heal the cross-channel key so future polls + the Calendly webhook
                // resolve this meeting deterministically (no more fuzzy dedup).
                data: { calendarEventId: compositeId, googleEventId: event.id },
              });
            } else if (!twin.googleEventId) {
              await prisma.booking.update({ where: { id: twin.id }, data: { googleEventId: event.id } });
            }
            continue;
          }
          // terminal twin at a different time → fall through to the rebook path
        }
      }

      // Freshness gate for row-minting on PAST events: a genuine late-discovered
      // booking or same-day rebook has a recent created/updated stamp; a stale one
      // is replayed history (cold-start calendar scan, old drag residue) and must
      // never mint rows — that's how phantom bookings with backdated activity
      // happen. Future events always pass.
      if (eventStart.getTime() <= Date.now() && !isFreshEdit(event)) continue;

      // A personal note that merely mentions "Calendly" is not a demo: no
      // Calendly "Event Name" line, no guest, and no phone number.
      if (!eventTypeName && !prospectEmail && !prospectPhone) continue;

      // A brand-new GCal event for a prospect whose previous demo no-showed or was
      // marked rescheduled = a real rebook event. The old row is frozen where it sits
      // (the no-show stays in its week) and a successor is created for the new meeting.
      // Only email-based matching (any attendee email) — the previous first-name
      // fallback collided across unrelated prospects ("Pat Dreiling" hijacking
      // "Patti Syme").
      if (attendeeEmails.length) {
        const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
        const pastNoShow = await prisma.booking.findFirst({
          where: {
            prospectEmail: { in: attendeeEmails, mode: "insensitive" },
            demoDate: { gte: sixtyDaysAgo, lt: eventStart },
            supersededAt: null,
            demo: { status: { in: ["no_show", "rescheduled"] } },
          },
          orderBy: { demoDate: "desc" },
          include: { demo: true },
        });

        if (pastNoShow) {
          await supersedeAndCreate({
            old: pastNoShow,
            newDemoDate: eventStart,
            newCalendarEventId: compositeId,
            // event.created so a historical event discovered late lands on its real
            // booking day, not the day sync first saw it
            bookedAt: getEventBookedAt(event),
            // most-recent setter gets credit for the rebook
            setterId: await resolveRebookSetter(description, pastNoShow.setterId),
            closerId,
            closerSource,
          });
          results.updated++;
          continue;
        }
      }

      // Resolve setter + lead source. "Booked by" naming the closer whose calendar
      // this is = the closer booked it themselves → self-sourced (contract §4.6).
      // Closers double as setters: the booking closer always takes setter credit
      // (scoreboard activity; setter PAY stays role-gated so this never pays them).
      let setterId: string | null = null;
      let leadSource = LEAD_SOURCE_FED;
      const setterName = parseSetterName(description);
      if (setterName) {
        // GCal sync does not auto-create setters. The webhook owns that, and a
        // known alias must not mint a junk row from a calendar description.
        const attributed = await resolveBookedByAttribution(setterName, { allowCreate: false });
        setterId = attributed.setterId;
        if (attributed.closerId && closerId && attributed.closerId === closerId) {
          leadSource = LEAD_SOURCE_SELF;
        } else if (isSelfSourcedViaIdentity(setterId, closerId)) {
          // Setter alias of the host closer (Ming = Matthew) → full-cycle self-sourced
          leadSource = LEAD_SOURCE_SELF;
        }
      }

      // Find or create week
      const { start, end } = getWeekRange(eventStart);
      const week = await prisma.week.upsert({
        where: { weekStart: start },
        create: { weekStart: start, weekEnd: end },
        update: {},
      });

      const newInviteStatus = getInviteStatus(event.attendees, calendarEmail);
      const booking = await prisma.booking.create({
        data: {
          weekId: week.id,
          prospectName,
          prospectEmail,
          prospectPhone,
          inviteStatus: newInviteStatus,
          inviteStatusAt: newInviteStatus ? new Date() : null,
          inviteAcceptedAt: newInviteStatus === "accepted" ? new Date() : null,
          setterId,
          // Use the GCal event's actual creation time so a historical event discovered
          // by sync (e.g. previously hidden by a dedup bug) lands on its real booking
          // day in May, not the day sync first saw it.
          bookedAt: getEventBookedAt(event),
          demoDate: eventStart,
          calendarEventId: compositeId,
          googleEventId: event.id,
          source: "gcal_sync",
          leadSource,
        },
      });

      await prisma.demo.create({
        data: {
          bookingId: booking.id,
          weekId: week.id,
          closerId,
          closerSource,
        },
      });

      results.new++;
    } catch (e) {
      results.errors.push(`${closerName}/${event.id}: ${String(e).slice(0, 150)}`);
    }
  }

  return results;
}

// Scan recent + upcoming live bookings for same-person pairs booked within an
// hour of each other and record each pair once on the audit log. Catches every
// duplication flavor — including Calendly-side double-books the gcal matchers never see.
async function flagDuplicatePairs() {
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const rows = await prisma.booking.findMany({
    where: { supersededAt: null, demoDate: { gte: since } },
    select: {
      id: true,
      prospectName: true,
      prospectEmail: true,
      prospectPhone: true,
      demoDate: true,
      source: true,
      demo: { select: { status: true } },
    },
    orderBy: { demoDate: "asc" },
  });

  const pairs: [typeof rows[number], typeof rows[number]][] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (Math.abs(a.demoDate.getTime() - b.demoDate.getTime()) > 60 * 60 * 1000) continue;
      const sameName =
        a.prospectName.trim().toLowerCase() === b.prospectName.trim().toLowerCase() &&
        a.prospectName.trim().length > 2;
      const pa = normalizePhoneDigits(a.prospectPhone);
      const pb = normalizePhoneDigits(b.prospectPhone);
      const samePhone = !!pa && pa === pb;
      if (sameName || samePhone) pairs.push([a, b]);
    }
  }
  if (pairs.length === 0) return;

  for (const [a, b] of pairs) {
    const pairKey = [a.id, b.id].sort().join("+");
    const already = await prisma.auditLog.findFirst({
      where: { action: "duplicate_pair_flagged", entityId: pairKey },
    });
    if (already) continue;
    await prisma.auditLog.create({
      data: {
        entityType: "booking",
        entityId: pairKey,
        action: "duplicate_pair_flagged",
        newValue: JSON.stringify({
          prospect: a.prospectName,
          demoDate: a.demoDate,
          rows: [
            { id: a.id, source: a.source, email: a.prospectEmail, status: a.demo?.status },
            { id: b.id, source: b.source, email: b.prospectEmail, status: b.demo?.status },
          ],
        }),
        performedBy: "gcal_sync",
      },
    });
  }
}

// --- Route handlers ---

export async function GET() {
  return POST();
}

export async function POST() {
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKeyRaw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;

  if (!clientEmail || !privateKeyRaw) {
    return NextResponse.json(
      { error: "GOOGLE_SERVICE_ACCOUNT_EMAIL or GOOGLE_SERVICE_ACCOUNT_KEY not set" },
      { status: 500 }
    );
  }

  // The key may be stored with escaped newlines
  const privateKey = privateKeyRaw.replace(/\\n/g, "\n");

  const syncLog = await prisma.syncLog.create({
    data: { source: "gcal", syncType: "calendar_poll", status: "success", startedAt: new Date() },
  });

  const totals = { new: 0, updated: 0, canceled: 0, scanned: 0, errors: [] as string[], skippedCalendars: [] as CalendarNotShared[] };

  try {
    const accessToken = await getAccessToken(clientEmail, privateKey);

    for (const cal of CALENDARS) {
      const result = await syncCalendar(cal, accessToken);
      totals.new += result.new;
      totals.updated += result.updated;
      totals.canceled += result.canceled;
      totals.scanned += result.scanned;
      totals.errors.push(...result.errors);
      if (result.skippedNotShared) totals.skippedCalendars.push(result.skippedNotShared);
    }

    const syncStatus = gcalSyncLogUpdate({
      errors: totals.errors,
      skippedNotShared: totals.skippedCalendars,
      calendarsAttempted: CALENDARS.length,
    });

    await prisma.syncLog.update({
      where: { id: syncLog.id },
      data: {
        recordsSynced: totals.new + totals.updated + totals.canceled,
        status: syncStatus.status,
        errorMessage: syncStatus.errorMessage,
        completedAt: new Date(),
      },
    });

    // Duplicate tripwire: whatever the matchers miss should surface in minutes,
    // not sit until payroll. Two LIVE rows for the same person (name or phone)
    // within an hour of each other = a double-counted meeting; record each pair
    // once (AuditLog dedup on the pair key). Review them on /demos.
    try {
      await flagDuplicatePairs();
    } catch { /* tripwire failure never blocks the sync */ }
  } catch (e) {
    await prisma.syncLog.update({
      where: { id: syncLog.id },
      data: {
        status: "error",
        errorMessage: String(e).slice(0, 500),
        completedAt: new Date(),
      },
    });

    return NextResponse.json({ error: String(e) }, { status: 500 });
  }

  const syncStatus = gcalSyncLogUpdate({
    errors: totals.errors,
    skippedNotShared: totals.skippedCalendars,
    calendarsAttempted: CALENDARS.length,
  });
  const skipNote = totals.skippedCalendars.length
    ? ` Skipped not-shared: ${totals.skippedCalendars.map((s) => `${s.email} HTTP ${s.httpStatus}`).join(", ")}.`
    : "";

  return NextResponse.json({
    success: gcalSyncSucceeded({
      status: syncStatus.status,
      skippedCount: totals.skippedCalendars.length,
      calendarsAttempted: CALENDARS.length,
    }),
    status: syncStatus.status,
    message: `GCal sync: ${totals.new} new, ${totals.updated} rescheduled, ${totals.canceled} canceled (${totals.scanned} Calendly events scanned).${skipNote}`,
    totals,
    calendars: CALENDARS.map((c) => c.email),
    skippedCalendars: totals.skippedCalendars,
    error: syncStatus.errorMessage,
  });
}
