// Pure merge/dedupe/filter logic for the live demo list (Calendly ∪ Google
// Calendar). No network and no database here — src/lib/demo-coordinator/
// live-sync.ts owns fetching and the DB overlay, so every edge case in this
// file is unit-testable offline with fixtures.

import {
  isDemoEventType,
  normalizeEmail,
  provisionalCloserFirstName,
  COLD_EMAIL_CALENDAR_EMAIL,
  ADMIN_CALENDAR_EMAIL,
} from "@/lib/demo-calendars";
import { normalizeEmailLower, normalizePhone10 } from "./keys";
import { preferProspectDisplayName } from "./prospect-name";
import { etDateString } from "./et-days";

// === Source item shapes (normalized by the fetchers) ===

export interface CalendlySourceItem {
  eventUuid: string;
  eventName: string;
  startTime: string; // ISO
  /** calendar_event.external_id — equals the Google event id when present. */
  externalId: string | null;
  hostEmail: string | null; // from event_memberships
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  prospectTimezone: string | null;
  listingAddress: string | null;
  /** Calendly "Booked by" answer, when the invitee Q&A has it. */
  bookedBy: string | null;
}

export interface GcalSourceItem {
  eventId: string;
  calendarEmail: string;
  summary: string;
  description: string;
  status: string; // confirmed | tentative | cancelled
  startTime: string | null; // ISO; null for all-day events
  isAllDay: boolean;
  htmlLink: string | null;
  isCalendly: boolean; // carries Calendly markers in summary/description
  ownerDeclined: boolean;
  externalAttendeeEmails: string[];
  /** Grassfed-internal attendees (@grsfd.co / @grassfed.tech). Optional for older fixtures. */
  internalAttendeeCount?: number;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  /** GCal "Booked by:" line, when the description has it. */
  bookedBy: string | null;
}

/** One live demo after merging, before the DB overlay. */
export interface MergedLiveDemo {
  calendlyEventUuid: string | null;
  gcalEventId: string | null;
  startTime: string; // ISO
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  prospectTimezone: string | null;
  listingAddress: string | null;
  /** Calendly host / GCal calendar — drives the closer chip. */
  hostEmail: string | null;
  htmlLink: string | null;
  sources: ("calendly" | "gcal")[];
  bookedBy: string | null;
}

// === Filters ===

/** Pull the Calendly event-type label out of a GCal description, if present. */
export function parseGcalEventTypeName(description: string | null | undefined): string | null {
  const match = (description || "").match(/Event Name\s*\n\s*([^\n]+)/i);
  return match ? match[1].trim() : null;
}

/**
 * Internal / operational / hiring meetings that must never appear as prospect
 * demos, even when an external guest is on the invite. "Grassfed" alone is not
 * a demo signal — training and kickoff titles include the company name.
 */
const NON_DEMO_MEETING_RE =
  /\b(training|kick-?offs?|onboarding|interviews?|recruit(?:ing|ment)?|hiring|stand-?ups?|payroll|billing|vendors?|legal|podcasts?|coaching|sdr|internal|all[- ]hands|office hours|operational|1\s*[:\-]\s*1|team(?:\s+(?:meeting|sync|standup|call))?|sync|content|strategy calls?|talk to sales|dealmachine|sales calls?)\b/i;

export function isNonDemoMeetingText(text: string | null | undefined): boolean {
  return NON_DEMO_MEETING_RE.test(text || "");
}

function looksLikeProspectDemo(summary: string, description: string): boolean {
  const text = `${summary} ${description}`;
  if (/\b(demo|walkthrough|call with)\b/i.test(text)) return true;
  if (/grassfed demo/i.test(text)) return true;
  if (/\bjust (listed|sold|closed)\b/i.test(text)) return true;
  if (/\s+and\s+(Colin|Will|Matthew|Mark)(\s+\w+)?\s*$/i.test(summary)) return true;
  return false;
}

/** Calendly keep-rule: real demo event types only, and never a reconnect. */
export function keepCalendlyEvent(eventName: string | null | undefined): boolean {
  if (isNonDemoMeetingText(eventName)) return false;
  if (!isDemoEventType(eventName)) return false;
  return !(eventName || "").toLowerCase().includes("reconnect");
}

/**
 * GCal keep-rule for the Demo Coordinator. Calendly-marked copies still have
 * to be real demo event types. Direct (non-Calendly) bookings survive only
 * when they have an external attendee AND look like a prospect demo (or a
 * live gcal_sync booking already recognizes the event). Internal titles,
 * training/onboarding, and crowded internal meetings are dropped even when
 * a booking id is already known.
 */
export function keepGcalEvent(
  ev: GcalSourceItem,
  knownGcalBookingEventIds: Set<string>
): boolean {
  if (ev.status === "cancelled") return false;
  if (/^cancell?ed:/i.test(ev.summary || "")) return false;
  const text = `${ev.summary} ${ev.description}`;
  if (text.toLowerCase().includes("reconnect")) return false;
  if (ev.isAllDay || !ev.startTime) return false;
  if (ev.ownerDeclined) return false;
  if (ev.externalAttendeeEmails.length === 0) return false;
  // Non-demo titles always lose, even when a stale gcal_sync booking id exists.
  // Scan the event title / Calendly event-type line only — never the full Q&A
  // description, which can contain words like "content", "sync", or "sales call".
  if (
    isNonDemoMeetingText(ev.summary) ||
    isNonDemoMeetingText(parseGcalEventTypeName(ev.description))
  ) {
    return false;
  }

  const eventTypeName = parseGcalEventTypeName(ev.description);
  if (ev.isCalendly) {
    if (eventTypeName) return keepCalendlyEvent(eventTypeName);
    return knownGcalBookingEventIds.has(ev.eventId) || looksLikeProspectDemo(ev.summary, ev.description);
  }

  const prospectLike = looksLikeProspectDemo(ev.summary, ev.description);
  if ((ev.internalAttendeeCount ?? 0) >= 3 && !prospectLike) return false;
  if (knownGcalBookingEventIds.has(ev.eventId)) {
    // Known-booking shortcut still cannot resurrect a non-demo meeting title.
    return !isNonDemoMeetingText(ev.summary);
  }
  return prospectLike;
}

/** Generic direct calls may be useful sidebar leads. Only explicit, confirmed
 * demos can independently establish an inbox identity without a Booking. */
export function verifiedCalendarDemo(event: GcalSourceItem) {
  if (event.status !== "confirmed" || !keepGcalEvent(event, new Set())) return false;
  const name = parseGcalEventTypeName(event.description);
  if (name) return keepCalendlyEvent(name);
  return /\b(?:demo|walkthrough|just (?:listed|sold|closed))\b/i.test(event.summary);
}

/** DB-only pending rows still have to look like real prospect demos. */
export function keepDbOnlyDemo(booking: {
  prospectName: string;
  prospectPhone?: string | null;
  prospectEmail?: string | null;
}): boolean {
  return !isNonDemoMeetingText(booking.prospectName);
}

/** Cross-calendar dedupe: the same GCal event id on several calendars counts once. */
export function dedupeGcalAcrossCalendars(events: GcalSourceItem[]): GcalSourceItem[] {
  const seen = new Map<string, GcalSourceItem>();
  for (const ev of events) {
    const existing = seen.get(ev.eventId);
    if (!existing) {
      seen.set(ev.eventId, ev);
      continue;
    }
    // Prefer the copy with richer identity (an email beats none).
    if (!existing.prospectEmail && ev.prospectEmail) seen.set(ev.eventId, ev);
  }
  return [...seen.values()];
}

// === Merge ===

const startsWithin = (aIso: string, bIso: string, ms: number) =>
  Math.abs(new Date(aIso).getTime() - new Date(bIso).getTime()) <= ms;

/**
 * Calendly ∪ GCal with Calendly as the richer source of truth.
 * Dedupe order:
 *  1. calendly.externalId === gcal.eventId (deterministic key)
 *  2. same normalized lowercase email AND start within 60 seconds
 * GCal contributes htmlLink (and the row itself for direct bookings).
 */
export function mergeCalendlyAndGcal(
  calendly: CalendlySourceItem[],
  gcal: GcalSourceItem[],
  /** Optional extra key map: calendly uuid -> google event id learned from DB Booking.googleEventId. */
  calendlyUuidToGoogleId: Map<string, string> = new Map()
): MergedLiveDemo[] {
  const merged: MergedLiveDemo[] = [];
  const claimedGcal = new Set<string>();

  for (const c of calendly) {
    const googleId = c.externalId || calendlyUuidToGoogleId.get(c.eventUuid) || null;
    let twin: GcalSourceItem | undefined;
    if (googleId) twin = gcal.find((g) => g.eventId === googleId);
    if (!twin) {
      const email = normalizeEmail(c.prospectEmail);
      if (email) {
        twin = gcal.find(
          (g) =>
            !claimedGcal.has(g.eventId) &&
            g.startTime &&
            startsWithin(g.startTime, c.startTime, 60_000) &&
            g.externalAttendeeEmails.some((a) => normalizeEmail(a) === email)
        );
      }
    }
    if (twin) claimedGcal.add(twin.eventId);
    merged.push({
      calendlyEventUuid: c.eventUuid,
      gcalEventId: twin?.eventId || googleId,
      startTime: c.startTime,
      prospectName: c.prospectName,
      prospectEmail: normalizeEmail(c.prospectEmail),
      prospectPhone: c.prospectPhone,
      prospectTimezone: c.prospectTimezone,
      listingAddress: c.listingAddress,
      hostEmail: normalizeEmail(c.hostEmail),
      htmlLink: twin?.htmlLink || null,
      sources: twin ? ["calendly", "gcal"] : ["calendly"],
      bookedBy: c.bookedBy || twin?.bookedBy || null,
    });
  }

  for (const g of gcal) {
    if (claimedGcal.has(g.eventId)) continue;
    merged.push({
      calendlyEventUuid: null,
      gcalEventId: g.eventId,
      startTime: g.startTime!,
      prospectName: g.prospectName,
      prospectEmail: normalizeEmail(g.prospectEmail),
      prospectPhone: g.prospectPhone,
      prospectTimezone: null,
      listingAddress: null,
      hostEmail: normalizeEmail(g.calendarEmail),
      htmlLink: g.htmlLink,
      sources: ["gcal"],
      bookedBy: g.bookedBy || null,
    });
  }

  merged.sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
  return merged;
}

// === Closer chip ===

export interface CloserLabel {
  closerName: "Colin" | "Matthew" | null;
  /** Set only when unassigned on a shared calendar. */
  calendarLabel: string | null;
}

/**
 * Display rule (NOT credit — never map a shared calendar to Colin): a stored
 * Demo.closerId wins; else a personal host email; else the shared-calendar
 * label. Mirrors the demoCalendarsForSync table.
 */
export function closerLabelFor(
  dbCloserName: string | null,
  hostEmail: string | null
): CloserLabel {
  if (dbCloserName) {
    const first = dbCloserName.split(/\s+/)[0];
    if (/^colin$/i.test(first)) return { closerName: "Colin", calendarLabel: null };
    if (/^matthew$/i.test(first)) return { closerName: "Matthew", calendarLabel: null };
    return { closerName: null, calendarLabel: null };
  }
  const personal = provisionalCloserFirstName(hostEmail);
  if (personal) return { closerName: personal, calendarLabel: null };
  const n = normalizeEmail(hostEmail);
  if (n === COLD_EMAIL_CALENDAR_EMAIL) return { closerName: null, calendarLabel: "Cold email calendar" };
  if (n === ADMIN_CALENDAR_EMAIL) return { closerName: null, calendarLabel: "Admin calendar" };
  return { closerName: null, calendarLabel: null };
}

// === Same-day merge / moved-row cleanup ===

export interface CoordinatorRowLite {
  sourceKey: string;
  bookingId: string | null;
  demoDate: string | null;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  groupId: string | null;
  sources?: string[];
  conversationId?: string | null;
  listingAddress?: string | null;
}

function rowRichness(row: CoordinatorRowLite): number {
  let score = 0;
  if (row.bookingId) score += 8;
  if (row.groupId) score += 4;
  if (row.conversationId) score += 2;
  if (row.prospectPhone) score += 2;
  if (row.prospectEmail) score += 1;
  if (row.listingAddress) score += 1;
  if ((row.sources || []).includes("calendly")) score += 1;
  if ((row.sources || []).includes("gcal")) score += 1;
  if ((row.sources || []).includes("db")) score += 1;
  return score;
}

function rowsShareIdentity(a: CoordinatorRowLite, b: CoordinatorRowLite): boolean {
  if (a.groupId && b.groupId && a.groupId === b.groupId) return true;
  const emailA = normalizeEmailLower(a.prospectEmail);
  const emailB = normalizeEmailLower(b.prospectEmail);
  if (emailA && emailB && emailA === emailB) return true;
  const phoneA = normalizePhone10(a.prospectPhone);
  const phoneB = normalizePhone10(b.prospectPhone);
  return !!phoneA && phoneA === phoneB;
}

function startsWithinMs(aIso: string | null, bIso: string | null, ms: number): boolean {
  if (!aIso || !bIso) return false;
  return Math.abs(new Date(aIso).getTime() - new Date(bIso).getTime()) <= ms;
}

/**
 * Merge same-day rows that share email, phone, or groupId and start within
 * 5 minutes. Keeps the richer row (booking id, group, phone, sources).
 */
export function mergeSameDayDuplicateRows<T extends CoordinatorRowLite>(rows: T[]): T[] {
  const kept: T[] = [];
  for (const row of rows) {
    const idx = kept.findIndex(
      (existing) => rowsShareIdentity(existing, row) && startsWithinMs(existing.demoDate, row.demoDate, 5 * 60_000)
    );
    if (idx < 0) {
      kept.push(row);
      continue;
    }
    kept[idx] = rowRichness(row) > rowRichness(kept[idx]) ? row : kept[idx];
  }
  return kept;
}

function rowDateEt(row: CoordinatorRowLite, fallback: string): string {
  if (!row.demoDate) return fallback;
  const parsed = new Date(row.demoDate);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return etDateString(parsed);
}

/**
 * Drop stored-only rows whose booking moved, or whose email/phone has a newer
 * active booking on a later ET day. Past/earlier bookings never drop today's card.
 */
export function dropMovedStoredRows<T extends CoordinatorRowLite>(
  storedOnly: T[],
  opts: {
    listDateEt: string;
    bookingDayById: Map<string, string>;
    movedIdentities: Array<{
      email: string | null;
      phone: string | null;
      groupId: string | null;
      demoDateEt: string;
    }>;
  }
): T[] {
  return storedOnly.filter((row) => {
    if (row.bookingId) {
      const day = opts.bookingDayById.get(row.bookingId);
      if (day && day !== opts.listDateEt) return false;
    }
    const storedDay = rowDateEt(row, opts.listDateEt);
    for (const moved of opts.movedIdentities) {
      if (!moved.demoDateEt || moved.demoDateEt <= storedDay) continue;
      if (row.groupId && moved.groupId && row.groupId === moved.groupId) return false;
      const email = normalizeEmailLower(row.prospectEmail);
      const movedEmail = normalizeEmailLower(moved.email);
      if (email && movedEmail && email === movedEmail) return false;
      const phone = normalizePhone10(row.prospectPhone);
      const movedPhone = normalizePhone10(moved.phone);
      if (phone && movedPhone && phone === movedPhone) return false;
    }
    return true;
  });
}

export function displayProspectName(
  liveName: string | null | undefined,
  bookingName?: string | null,
  email?: string | null
): string {
  return preferProspectDisplayName(bookingName, liveName, email);
}

// === Duplicate hinting ===

/** Flag same-day duplicates sharing an email or phone (amber "Possible duplicate"). */
export function flagSameDayDuplicates<
  T extends { prospectEmail: string | null; prospectPhone: string | null }
>(items: T[]): Set<T> {
  const flagged = new Set<T>();
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const emailDup =
        !!a.prospectEmail && normalizeEmail(a.prospectEmail) === normalizeEmail(b.prospectEmail);
      const phoneDup =
        !!normalizePhone10(a.prospectPhone) &&
        normalizePhone10(a.prospectPhone) === normalizePhone10(b.prospectPhone);
      if (emailDup || phoneDup) {
        flagged.add(a);
        flagged.add(b);
      }
    }
  }
  return flagged;
}

// === DB matching (pure — rows in, match out; live-sync supplies the rows) ===

export interface BookingRowLite {
  id: string;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  prospectTimezone: string | null;
  listingAddress: string | null;
  googleEventId: string | null;
  calendarEventId: string | null;
  demoDate: Date;
  supersededAt: Date | null;
  inviteStatus: string | null;
  createdAt: Date;
  source: string;
  demo: { status: string; closer: { name: string } | null } | null;
  setterId?: string | null;
  setter?: { id: string; name: string } | null;
}

export interface GroupRowLite {
  groupId: string;
  bookingId: string | null;
  prospectPhone: string | null;
  participants: string | null;
  lastInboundAt: Date | null;
}

/**
 * Match one merged live item to its Booking rows. A live row wins; a
 * superseded-only match (Daysi Quiles: reschedule froze the row but the
 * Calendly event is still active) is returned separately so the caller can show
 * the item with dbMismatch and use the frozen row ONLY to find group/phone.
 */
export function matchBooking(
  item: Pick<MergedLiveDemo, "calendlyEventUuid" | "gcalEventId" | "prospectEmail" | "startTime">,
  bookings: BookingRowLite[]
): { live: BookingRowLite | null; superseded: BookingRowLite | null } {
  const calendlyKey = item.calendlyEventUuid ? `calendly_${item.calendlyEventUuid}` : null;
  const candidates = bookings.filter((b) => {
    if (item.gcalEventId && b.googleEventId === item.gcalEventId) return true;
    if (calendlyKey && b.calendarEventId === calendlyKey) return true;
    if (
      item.prospectEmail &&
      normalizeEmail(b.prospectEmail) === item.prospectEmail &&
      Math.abs(b.demoDate.getTime() - new Date(item.startTime).getTime()) <= 4 * 60 * 60 * 1000
    ) {
      return true;
    }
    return false;
  });
  return {
    live: candidates.find((b) => !b.supersededAt) || null,
    superseded: candidates.find((b) => !!b.supersededAt) || null,
  };
}

function pickNewerGroup(a: GroupRowLite | null, b: GroupRowLite): GroupRowLite {
  if (!a) return b;
  return (b.lastInboundAt?.getTime() ?? 0) > (a.lastInboundAt?.getTime() ?? 0) ? b : a;
}

/**
 * Find a prospect's SendBlue group: explicit bookingId link first (live, then
 * superseded fallback), then normalized last-10 phone against prospectPhone and
 * the parsed participants roster — "+1 425-870-6396" and "4258706396" match.
 * Internal coaching groups must be filtered out before calling this.
 */
export function groupFor(
  groups: GroupRowLite[],
  bookingIds: string[],
  phone: string | null
): GroupRowLite | null {
  for (const id of bookingIds) {
    const byBooking = groups.find((g) => g.bookingId === id);
    if (byBooking) return byBooking;
  }
  const ten = normalizePhone10(phone);
  if (!ten) return null;
  let best: GroupRowLite | null = null;
  for (const g of groups) {
    if (normalizePhone10(g.prospectPhone) === ten) {
      best = pickNewerGroup(best, g);
      continue;
    }
    if (!g.participants) continue;
    try {
      const parsed = JSON.parse(g.participants);
      if (
        Array.isArray(parsed) &&
        parsed.some((p) => typeof p !== "object" && normalizePhone10(String(p)) === ten)
      ) {
        best = pickNewerGroup(best, g);
      }
    } catch {
      if (g.participants.includes(ten)) best = pickNewerGroup(best, g);
    }
  }
  return best;
}

// === Calendly helpers shared by fetcher + webhook ===

/** Listing-address Q&A rule (same as the Calendly webhook): listing/address/zip. */
export function listingAddressFromQna(
  qna: Array<{ question?: string | null; answer?: string | null }> | null | undefined
): string | null {
  if (!Array.isArray(qna)) return null;
  for (const q of qna) {
    const ql = (q.question || "").toLowerCase();
    if (ql.includes("listing") || ql.includes("address") || ql.includes("zip")) {
      const answer = q.answer?.trim();
      if (answer) return answer;
    }
  }
  return null;
}

/** GCal-only fallback: "Listing address...: <value>" line in the description. */
export function listingAddressFromDescription(description: string | null | undefined): string | null {
  const match = (description || "").match(/listing\s*address[^:]*:\s*(.+)/i);
  return match ? match[1].trim() : null;
}
