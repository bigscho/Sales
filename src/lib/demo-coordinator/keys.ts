// Canonical DemoCoordinatorItem.sourceKey — the single source of truth used by
// live sync, webhooks, sidebar GET/PATCH, and manual add. Key priority:
//   booking > calendly > gcal > sendblue > manual
// gcal keys deliberately omit the calendar email so cross-calendar guest copies
// of the same event share one key. Plus the phone/email normalizers every
// coordinator surface shares (same behavior as confirmations/worklist
// normalizePhone and demo-calendars normalizeEmail — kept dependency-free here
// so the whole module stays pure for offline tests).

export interface SourceKeyInput {
  /** Live (non-superseded) Booking.id, when matched. */
  bookingId?: string | null;
  /** Active Calendly scheduled-event uuid (even when only a superseded DB row matches). */
  calendlyEventUuid?: string | null;
  /** Google Calendar event id (NOT the composite `<id>_<Closer>` key). */
  gcalEventId?: string | null;
  /** SendBlue group with no matched booking. */
  sendblueGroupId?: string | null;
  /** Manual fallback uuid (caller supplies, e.g. crypto.randomUUID()). */
  manualUuid?: string | null;
}

export function canonicalSourceKey(input: SourceKeyInput): string {
  if (input.bookingId) return `booking:${input.bookingId}`;
  if (input.calendlyEventUuid) return `calendly:${input.calendlyEventUuid}`;
  if (input.gcalEventId) return `gcal:${input.gcalEventId}`;
  if (input.sendblueGroupId) return `sendblue:${input.sendblueGroupId}`;
  if (input.manualUuid) return `manual:${input.manualUuid}`;
  throw new Error("canonicalSourceKey: no identifier supplied");
}

export function parseSourceKey(key: string): { kind: string; id: string } | null {
  const idx = key.indexOf(":");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { kind: key.slice(0, idx), id: key.slice(idx + 1) };
}

/** Last 10 digits, or null when too short to be a usable US number. */
export function normalizePhone10(p: string | number | null | undefined): string | null {
  const digits = String(p ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

/**
 * Prisma filters for a phone stored in any common format. Bookings keep
 * Calendly's "+1 555-555-5555", so a bare 10-digit contains never matches.
 */
export function bookingPhoneFilters(ten: string): Array<{ prospectPhone: { contains: string } }> {
  const [a, b, c] = [ten.slice(0, 3), ten.slice(3, 6), ten.slice(6)];
  return [ten, [a, b, c].join("-"), "(" + a + ") " + b + "-" + c, [a, b, c].join("."), [a, b, c].join(" ")].map(
    (contains) => ({ prospectPhone: { contains } })
  );
}

/** Trimmed, lowercased email — or null for blanks and non-emails. */
export function normalizeEmailLower(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  if (!trimmed || !trimmed.includes("@")) return null;
  return trimmed;
}

/** tel: href (+1 E.164) for a usable US number; null disables the Call button. */
export function telHref(phone: string | null | undefined): string | null {
  const ten = normalizePhone10(phone);
  return ten ? `tel:+1${ten}` : null;
}

/** "(717) 891-7147" display, or null when the number is missing/short. */
export function formatPhoneDisplay(phone: string | null | undefined): string | null {
  const ten = normalizePhone10(phone);
  if (!ten) return null;
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}
