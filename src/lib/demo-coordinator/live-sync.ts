// Live demo fetchers + DB overlay for the coordinator sidebar. Network and
// Prisma live here; all merge/filter decisions are the pure functions in
// ./live-demos.ts. Results are cached in memory for 60 seconds per ET day with
// stale-while-error: a Calendly/Google outage returns the last good list plus
// liveSyncError instead of an empty sidebar.

import { prisma } from "@/lib/db";
import { getGoogleAccessToken } from "@/lib/google-auth";
import {
  demoCalendarsForSync,
  eventBelongsToOtherDemoCalendar,
  normalizeEmail,
} from "@/lib/demo-calendars";
import { loadOptOutIndex, matchesOptOut } from "@/lib/confirmations/opt-out";
import { etDayBoundsUtc, etDateString } from "./et-days";
import { canonicalSourceKey } from "./keys";
import {
  closerLabelFor,
  dedupeGcalAcrossCalendars,
  displayProspectName,
  flagSameDayDuplicates,
  groupFor,
  isNonDemoMeetingText,
  keepCalendlyEvent,
  keepDbOnlyDemo,
  keepGcalEvent,
  verifiedCalendarDemo,
  listingAddressFromQna,
  matchBooking,
  mergeCalendlyAndGcal,
  mergeSameDayDuplicateRows,
  type BookingRowLite,
  type CalendlySourceItem,
  type GcalSourceItem,
  type GroupRowLite,
} from "./live-demos";
import {
  bookedByFromDescription,
  bookedByFromQna,
  isSolomonOwnedDemo,
} from "./solomon-experiment";

const SOURCE_TIMEOUT_MS = 6000;
const CACHE_TTL_MS = 60_000;
const INVITEE_CONCURRENCY = 5;

export interface LiveDemoDisplay {
  verifiedDemoAt?: string;
  sourceKey: string;
  bookingId: string | null;
  calendlyEventUuid: string | null;
  gcalEventId: string | null;
  demoDate: string; // ISO
  demoDateEt: string; // YYYY-MM-DD ET
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  prospectTimezone: string | null;
  listingAddress: string | null;
  addressKind: "listing" | "area_only" | "none";
  setterId: string | null;
  setterName: string | null;
  bookedBy: string | null;
  solomonOwned: boolean;
  closerName: "Colin" | "Matthew" | null;
  calendarLabel: string | null;
  htmlLink: string | null;
  groupId: string | null;
  groupLastInboundAt: string | null;
  inviteStatus: string | null;
  demoStatus: string | null;
  dbMismatch: boolean;
  statusMismatch: boolean;
  optedOut: boolean;
  possibleDuplicate: boolean;
  bookingCreatedAt: string | null; // "New" badge
  movedFrom: string | null; // DB demoDate when the live time differs ("Moved: was 1:00 PM")
  sources: ("calendly" | "gcal" | "db")[];
}

export interface LiveDemosResult {
  items: LiveDemoDisplay[];
  liveSyncError: string | null;
  fetchedAt: string;
}

// === Calendly fetch ===

let cachedOrgUri: string | null = null;

async function calendlyGet(path: string, token: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`https://api.calendly.com${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    // Next 14 caches GET fetches even in force-dynamic route handlers, which
    // kept showing moved demos at their old time.
    cache: "no-store",
    signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`calendly_http_${res.status}`);
  return res.json();
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function fetchCalendlyDemos(startUtc: Date, endUtc: Date): Promise<CalendlySourceItem[]> {
  const token = process.env.CALENDLY_API_TOKEN;
  if (!token) throw new Error("calendly_token_missing");
  if (!cachedOrgUri) {
    const me = await calendlyGet("/users/me", token);
    cachedOrgUri =
      ((me?.resource as Record<string, unknown> | undefined)?.current_organization as string) || null;
    if (!cachedOrgUri) throw new Error("calendly_org_missing");
  }

  type RawEvent = {
    uri: string;
    name?: string;
    start_time?: string;
    calendar_event?: { external_id?: string | null } | null;
    event_memberships?: { user_email?: string }[];
  };
  const events: RawEvent[] = [];
  let next: string | null =
    `/scheduled_events?organization=${encodeURIComponent(cachedOrgUri)}&status=active` +
    `&min_start_time=${startUtc.toISOString()}&max_start_time=${endUtc.toISOString()}&count=100`;
  while (next) {
    const data = await calendlyGet(next, token);
    events.push(...(((data?.collection as RawEvent[]) || []) ?? []));
    const nextUrl = (data?.pagination as { next_page?: string } | undefined)?.next_page;
    next = nextUrl ? nextUrl.replace("https://api.calendly.com", "") : null;
  }

  const kept = events.filter((e) => e.uri && e.start_time && keepCalendlyEvent(e.name));

  return (
    await mapWithConcurrency(kept, INVITEE_CONCURRENCY, async (event) => {
      const eventUuid = event.uri.split("/scheduled_events/")[1]?.split("/")[0] || "";
      type RawInvitee = {
        name?: string;
        email?: string;
        status?: string;
        timezone?: string;
        questions_and_answers?: { question?: string; answer?: string }[];
      };
      let invitee: RawInvitee | null = null;
      try {
        const data = await calendlyGet(`/scheduled_events/${eventUuid}/invitees?count=100`, token);
        const collection = ((data?.collection as RawInvitee[]) || []).filter(
          (i) => i.status === "active"
        );
        invitee = collection[0] || null;
      } catch {
        // invitee fetch failure: keep the event with calendar-level data only
      }
      if (!invitee) return null;
      const qna = invitee.questions_and_answers || [];
      const phoneQ = qna.find((q) => (q.question || "").toLowerCase().includes("phone"));
      return {
        eventUuid,
        eventName: event.name || "",
        startTime: event.start_time!,
        externalId: event.calendar_event?.external_id || null,
        hostEmail: event.event_memberships?.[0]?.user_email || null,
        prospectName: displayProspectName(invitee.name?.trim() || "Unknown", null, invitee.email),
        prospectEmail: invitee.email || null,
        prospectPhone: phoneQ?.answer || null,
        prospectTimezone: invitee.timezone || null,
        listingAddress: listingAddressFromQna(qna),
        bookedBy: bookedByFromQna(qna),
      } satisfies CalendlySourceItem;
    })
  ).filter((x): x is CalendlySourceItem => x !== null);
}

// === Google Calendar fetch ===

let cachedGoogleToken: { token: string; expiresAt: number } | null = null;

async function googleToken(): Promise<string> {
  if (cachedGoogleToken && Date.now() < cachedGoogleToken.expiresAt - 60_000) {
    return cachedGoogleToken.token;
  }
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const keyRaw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!email || !keyRaw) throw new Error("google_service_account_missing");
  const token = await getGoogleAccessToken(
    email,
    keyRaw.replace(/\\n/g, "\n"),
    "https://www.googleapis.com/auth/calendar.readonly"
  );
  cachedGoogleToken = { token, expiresAt: Date.now() + 55 * 60 * 1000 };
  return token;
}

function gcalProspectName(summary: string): string {
  const cleaned = summary
    .replace(/Grassfed Demo\s*[-:]\s*/i, "")
    .replace(/\s+and\s+(Colin|Will|Matthew|Mark)(\s+\w+)?\s*$/i, "")
    .trim();
  return cleaned || summary || "Unknown";
}

function isCalendlyMarked(summary: string, description: string): boolean {
  const text = `${description} ${summary}`;
  return (
    text.includes("Calendly") ||
    text.includes("Grassfed Demo") ||
    text.includes("Booked by") ||
    text.includes("Event Name")
  );
}

async function fetchGcalDemos(
  startUtc: Date,
  endUtc: Date
): Promise<{ items: GcalSourceItem[]; failedCalendars: string[] }> {
  const token = await googleToken();
  const items: GcalSourceItem[] = [];
  const failedCalendars: string[] = [];

  type RawGcalEvent = {
    id: string;
    summary?: string;
    description?: string;
    status?: string;
    htmlLink?: string;
    start?: { dateTime?: string; date?: string };
    organizer?: { email?: string };
    attendees?: { email?: string; self?: boolean; responseStatus?: string }[];
  };

  // One failing calendar must not drop the other three.
  for (const cal of demoCalendarsForSync()) {
    try {
      const params = new URLSearchParams({
        timeMin: startUtc.toISOString(),
        timeMax: endUtc.toISOString(),
        singleEvents: "true",
        showDeleted: "false",
        maxResults: "250",
      });
      const res = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.email)}/events?${params}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
        }
      );
      if (!res.ok) {
        failedCalendars.push(cal.email);
        continue;
      }
      const data = (await res.json()) as { items?: RawGcalEvent[] };
      for (const ev of data.items || []) {
        if (!ev?.id) continue;
        if (
          eventBelongsToOtherDemoCalendar({
            organizerEmail: ev.organizer?.email,
            summary: ev.summary,
            calendarEmail: cal.email,
          })
        ) {
          continue;
        }
        const attendees = ev.attendees || [];
        const isInternalEmail = (email: string | undefined) => {
          const n = email?.toLowerCase();
          return !!n && (n.endsWith("@grsfd.co") || n.endsWith("@grassfed.tech"));
        };
        const external = attendees.filter((a) => {
          const email = a.email?.toLowerCase();
          return (
            !!email &&
            !isInternalEmail(email) &&
            !email.includes("calendly") &&
            email !== cal.email.toLowerCase()
          );
        });
        const internalAttendeeCount = attendees.filter((a) => isInternalEmail(a.email)).length;
        const summary = ev.summary || "";
        const description = ev.description || "";
        items.push({
          eventId: ev.id,
          calendarEmail: cal.email,
          summary,
          description,
          status: ev.status || "confirmed",
          startTime: ev.start?.dateTime || null,
          isAllDay: !ev.start?.dateTime && !!ev.start?.date,
          htmlLink: ev.htmlLink || null,
          isCalendly: isCalendlyMarked(summary, description),
          ownerDeclined: attendees.some((a) => a.self === true && a.responseStatus === "declined"),
          externalAttendeeEmails: external.map((a) => a.email!),
          internalAttendeeCount,
          prospectName: displayProspectName(gcalProspectName(summary), null, external[0]?.email || null),
          prospectEmail: external[0]?.email || null,
          prospectPhone: (description.match(/Phone Number:\s*(.+)/i)?.[1] || "").trim() || null,
          bookedBy: bookedByFromDescription(description),
        });
      }
    } catch {
      failedCalendars.push(cal.email);
    }
  }
  return { items, failedCalendars };
}

// === DB overlay ===

async function lookupFallbackArea(email: string | null): Promise<string | null> {
  if (!email) return null;
  const agent = await prisma.agent.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { city: true, state: true },
  });
  return agent?.city || agent?.state || null;
}

async function buildDisplayItems(ymd: string): Promise<{ items: LiveDemoDisplay[]; liveSyncError: string | null }> {
  const { startUtc, endUtc } = etDayBoundsUtc(ymd);

  // Both sources in parallel; either failing alone degrades, both failing throws.
  const [calendlyResult, gcalResult] = await Promise.allSettled([
    fetchCalendlyDemos(startUtc, endUtc),
    fetchGcalDemos(startUtc, endUtc),
  ]);

  const errors: string[] = [];
  const calendlyItems = calendlyResult.status === "fulfilled" ? calendlyResult.value : [];
  if (calendlyResult.status === "rejected") {
    errors.push("calendly_unavailable");
    console.error("live-sync calendly fetch failed:", (calendlyResult.reason as Error)?.message);
  }
  const gcalRaw = gcalResult.status === "fulfilled" ? gcalResult.value : { items: [], failedCalendars: [] };
  if (gcalResult.status === "rejected") {
    errors.push("gcal_unavailable");
    console.error("live-sync gcal fetch failed:", (gcalResult.reason as Error)?.message);
  } else if (gcalRaw.failedCalendars.length) {
    errors.push(`gcal_partial:${gcalRaw.failedCalendars.length}`);
  }
  if (calendlyResult.status === "rejected" && gcalResult.status === "rejected") {
    throw new Error("all_live_sources_failed");
  }

  // DB context for the same ET window.
  const bookings: BookingRowLite[] = await prisma.booking.findMany({
    where: { demoDate: { gte: startUtc, lt: endUtc } },
    select: {
      id: true,
      prospectName: true,
      prospectEmail: true,
      prospectPhone: true,
      prospectTimezone: true,
      listingAddress: true,
      googleEventId: true,
      calendarEventId: true,
      demoDate: true,
      supersededAt: true,
      inviteStatus: true,
      createdAt: true,
      source: true,
      demo: { select: { status: true, closer: { select: { name: true } } } },
      setterId: true,
      setter: { select: { id: true, name: true } },
    },
  });

  const knownGcalBookingEventIds = new Set(
    bookings
      .filter((b) => b.source === "gcal_sync" && !b.supersededAt && b.googleEventId)
      .map((b) => b.googleEventId!)
  );
  const calendlyUuidToGoogleId = new Map<string, string>();
  for (const b of bookings) {
    if (b.calendarEventId?.startsWith("calendly_") && b.googleEventId) {
      calendlyUuidToGoogleId.set(b.calendarEventId.slice("calendly_".length), b.googleEventId);
    }
  }

  const gcalKept = dedupeGcalAcrossCalendars(gcalRaw.items).filter((ev) =>
    keepGcalEvent(ev, knownGcalBookingEventIds)
  );
  const verifiedGcal = new Set(gcalKept.filter(verifiedCalendarDemo).map(e => e.eventId));
  const verifiedCalendly = new Set(calendlyItems.filter(e => e.eventName.trim() && keepCalendlyEvent(e.eventName)).map(e => e.eventUuid));
  const merged = mergeCalendlyAndGcal(calendlyItems, gcalKept, calendlyUuidToGoogleId);

  const groups: GroupRowLite[] = await prisma.sendblueGroup.findMany({
    where: { internal: false },
    select: {
      groupId: true,
      bookingId: true,
      prospectPhone: true,
      participants: true,
      lastInboundAt: true,
    },
  });
  const optOuts = await loadOptOutIndex();

  const items: LiveDemoDisplay[] = [];
  const matchedBookingIds = new Set<string>();

  // A calendar event whose live booking sits on another day is mid-move; do
  // not mint an orphan card for it here.
  const knownIds = new Set(bookings.map((b) => b.googleEventId).filter(Boolean));
  const strayIds = merged.map((m) => m.gcalEventId).filter((id): id is string => !!id && !knownIds.has(id));
  const movedAway = new Set(
    strayIds.length
      ? (
          await prisma.booking.findMany({
            where: { googleEventId: { in: strayIds }, supersededAt: null, demoDate: { gte: endUtc } },
            select: { googleEventId: true },
          })
        ).map((b) => b.googleEventId)
      : []
  );

  for (const m of merged) {
    const { live, superseded } = matchBooking(m, bookings);
    if (!live && !superseded && !m.calendlyEventUuid && m.gcalEventId && movedAway.has(m.gcalEventId)) continue;
    if (live) matchedBookingIds.add(live.id);
    const booking = live ?? superseded;
    if (
      isNonDemoMeetingText(m.prospectName) ||
      isNonDemoMeetingText(booking?.prospectName) ||
      !keepDbOnlyDemo({
        prospectName: m.prospectName,
        prospectPhone: m.prospectPhone,
        prospectEmail: m.prospectEmail,
      })
    ) {
      continue;
    }
    const prospectPhone = m.prospectPhone || booking?.prospectPhone || null;
    const prospectEmail = m.prospectEmail || normalizeEmail(booking?.prospectEmail) || null;
    const listingAddress = m.listingAddress || booking?.listingAddress || null;
    const addressKind: LiveDemoDisplay["addressKind"] = listingAddress
      ? "listing"
      : (await lookupFallbackArea(prospectEmail))
        ? "area_only"
        : "none";
    const areaOnly = addressKind === "area_only" ? await lookupFallbackArea(prospectEmail) : null;

    const label = closerLabelFor(live?.demo?.closer?.name ?? null, m.hostEmail);
    // Group: live booking id first, then the superseded booking (Daysi Quiles
    // case — the frozen row is still the thread's registration), then phone.
    const groupBookingIds = [live?.id, superseded?.id].filter((x): x is string => !!x);
    const group = groupFor(groups, groupBookingIds, prospectPhone);

    const liveStart = new Date(m.startTime).getTime();
    const moved =
      live && Math.abs(live.demoDate.getTime() - liveStart) > 60_000
        ? live.demoDate.toISOString()
        : null;
    const statusMismatch =
      !!live?.demo && ["cancelled", "rescheduled"].includes(live.demo.status);

    items.push({
      // Timestamp the provider read, not a later read from the stale cache.
      verifiedDemoAt: live || (!superseded && (verifiedCalendly.has(m.calendlyEventUuid || "") ||
        verifiedGcal.has(m.gcalEventId || ""))) ? new Date().toISOString() : undefined,
      sourceKey: canonicalSourceKey({
        bookingId: live?.id ?? null,
        calendlyEventUuid: m.calendlyEventUuid,
        gcalEventId: m.gcalEventId,
      }),
      bookingId: live?.id ?? null,
      calendlyEventUuid: m.calendlyEventUuid,
      gcalEventId: m.gcalEventId,
      demoDate: m.startTime,
      demoDateEt: etDateString(new Date(m.startTime)),
      prospectName: displayProspectName(m.prospectName, booking?.prospectName, prospectEmail),
      prospectEmail,
      prospectPhone,
      prospectTimezone: m.prospectTimezone || booking?.prospectTimezone || null,
      listingAddress: addressKind === "listing" ? listingAddress : areaOnly,
      addressKind,
      setterId: booking?.setterId ?? booking?.setter?.id ?? null,
      setterName: booking?.setter?.name ?? null,
      bookedBy: m.bookedBy,
      solomonOwned: isSolomonOwnedDemo({
        setterId: booking?.setterId ?? booking?.setter?.id ?? null,
        setterName: booking?.setter?.name ?? null,
        bookedBy: m.bookedBy,
      }),
      closerName: label.closerName,
      calendarLabel: label.calendarLabel,
      htmlLink: m.htmlLink,
      groupId: group?.groupId ?? null,
      groupLastInboundAt: group?.lastInboundAt?.toISOString() ?? null,
      inviteStatus: live?.inviteStatus ?? null,
      demoStatus: live?.demo?.status ?? null,
      dbMismatch: !live && !!superseded,
      statusMismatch,
      optedOut: matchesOptOut(optOuts, prospectPhone, group?.groupId ?? null),
      possibleDuplicate: false,
      bookingCreatedAt: live?.createdAt.toISOString() ?? null,
      movedFrom: moved,
      sources: m.sources,
    });
  }

  // DB-only pending demos (manual bookings, or rows whose live source was
  // missed) still belong on the call list.
  for (const b of bookings) {
    if (b.supersededAt || matchedBookingIds.has(b.id)) continue;
    if (!b.demo || b.demo.status !== "pending") continue;
    // No guest and no phone: a calendar note, not a prospect.
    if (!b.prospectEmail && !b.prospectPhone) continue;
    if (
      isNonDemoMeetingText(b.prospectName) ||
      !keepDbOnlyDemo({
        prospectName: b.prospectName,
        prospectPhone: b.prospectPhone,
        prospectEmail: b.prospectEmail,
      })
    ) {
      continue;
    }
    const label = closerLabelFor(b.demo.closer?.name ?? null, null);
    const group = groupFor(groups, [b.id], b.prospectPhone);
    const areaOnly = b.listingAddress ? null : await lookupFallbackArea(b.prospectEmail);
    items.push({
      sourceKey: canonicalSourceKey({ bookingId: b.id }),
      bookingId: b.id,
      calendlyEventUuid: b.calendarEventId?.startsWith("calendly_")
        ? b.calendarEventId.slice("calendly_".length)
        : null,
      gcalEventId: b.googleEventId,
      demoDate: b.demoDate.toISOString(),
      demoDateEt: etDateString(b.demoDate),
      prospectName: displayProspectName(b.prospectName, b.prospectName, b.prospectEmail),
      prospectEmail: normalizeEmail(b.prospectEmail),
      prospectPhone: b.prospectPhone,
      prospectTimezone: b.prospectTimezone,
      listingAddress: b.listingAddress || areaOnly,
      addressKind: b.listingAddress ? "listing" : areaOnly ? "area_only" : "none",
      setterId: b.setterId ?? b.setter?.id ?? null,
      setterName: b.setter?.name ?? null,
      bookedBy: null,
      solomonOwned: isSolomonOwnedDemo({
        setterId: b.setterId ?? b.setter?.id ?? null,
        setterName: b.setter?.name ?? null,
      }),
      closerName: label.closerName,
      calendarLabel: label.calendarLabel,
      htmlLink: null,
      groupId: group?.groupId ?? null,
      groupLastInboundAt: group?.lastInboundAt?.toISOString() ?? null,
      inviteStatus: b.inviteStatus,
      demoStatus: b.demo.status,
      dbMismatch: false,
      statusMismatch: false,
      optedOut: matchesOptOut(optOuts, b.prospectPhone, group?.groupId ?? null),
      possibleDuplicate: false,
      bookingCreatedAt: b.createdAt.toISOString(),
      movedFrom: null,
      sources: ["db"],
    });
  }

  const mergedRows = mergeSameDayDuplicateRows(items);
  items.length = 0;
  items.push(...mergedRows);

  const dupes = flagSameDayDuplicates(items);
  for (const item of items) {
    if (dupes.has(item)) item.possibleDuplicate = true;
  }
  items.sort((a, b) => new Date(a.demoDate).getTime() - new Date(b.demoDate).getTime());

  return { items, liveSyncError: errors.length ? errors.join(",") : null };
}

// === 60s cache, stale-while-error ===

const cache = new Map<string, { at: number; result: LiveDemosResult }>();

export async function listLiveDemos(ymd: string): Promise<LiveDemosResult> {
  const cached = cache.get(ymd);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.result;
  try {
    const { items, liveSyncError } = await buildDisplayItems(ymd);
    const result: LiveDemosResult = { items, liveSyncError, fetchedAt: new Date().toISOString() };
    cache.set(ymd, { at: Date.now(), result });
    return result;
  } catch (err) {
    console.error("live-sync failed:", err instanceof Error ? err.message : "error");
    if (cached) {
      return { ...cached.result, liveSyncError: "live_sync_failed_stale" };
    }
    return { items: [], liveSyncError: "live_sync_failed", fetchedAt: new Date().toISOString() };
  }
}

/** Which of the next 7 ET days have at least one live demo (for Next Demo Day). */
export async function demoDaysAhead(now: Date): Promise<Set<string>> {
  // One DB + source sweep would be 7 live fetches; bookings alone are a good
  // signal for which DAYS have demos (every Calendly/GCal demo lands a Booking
  // within minutes), so day presence uses the DB and the chosen day gets the
  // full live fetch.
  const today = etDateString(now);
  const { startUtc } = etDayBoundsUtc(today);
  const end = new Date(startUtc.getTime() + 9 * 24 * 60 * 60 * 1000);
  const bookings = await prisma.booking.findMany({
    where: {
      demoDate: { gte: startUtc, lt: end },
      supersededAt: null,
      demo: { status: "pending" },
    },
    select: {
      demoDate: true,
      setterId: true,
      setter: { select: { id: true, name: true } },
    },
  });
  const miaDays = bookings.filter(
    (b) =>
      !isSolomonOwnedDemo({
        setterId: b.setterId ?? b.setter?.id ?? null,
        setterName: b.setter?.name ?? null,
      })
  );
  return new Set(miaDays.map((b) => etDateString(b.demoDate)));
}

/**
 * Days in the next week with at least one of Solomon's pending demos.
 * Independent of Mia's day set, which drops Solomon-only days.
 */
export async function solomonDemoDaysAhead(now: Date): Promise<Set<string>> {
  const today = etDateString(now);
  const { startUtc } = etDayBoundsUtc(today);
  const end = new Date(startUtc.getTime() + 9 * 24 * 60 * 60 * 1000);
  const bookings = await prisma.booking.findMany({
    where: {
      demoDate: { gte: startUtc, lt: end },
      supersededAt: null,
      demo: { status: "pending" },
    },
    select: {
      demoDate: true,
      prospectName: true,
      prospectEmail: true,
      prospectPhone: true,
      setterId: true,
      setter: { select: { id: true, name: true } },
    },
  });
  return new Set(
    bookings
      .filter(
        (b) =>
          isSolomonOwnedDemo({
            setterId: b.setterId ?? b.setter?.id ?? null,
            setterName: b.setter?.name ?? null,
          }) &&
          (!!b.prospectEmail || !!b.prospectPhone) &&
          keepDbOnlyDemo({
            prospectName: b.prospectName,
            prospectEmail: b.prospectEmail,
            prospectPhone: b.prospectPhone,
          })
      )
      .map((b) => etDateString(b.demoDate))
  );
}
