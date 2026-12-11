// Confirmation copy + classification engine.
//
// A clean single Calendly property address still uses Colin's locked T-1
// wording (2026-08-04): the address leads, then the frozen email count.
// Anything else — missing, messy, ambiguous, multiple, zip, or a DB area
// guess — does not name a property. The cron sends the generic fallback
// instead of holding the row for a person to review.
//
// The multiple / zip / area templates below stay available for renderT1.
// The outbound T-1 body is chosen by t1MessageBody, which only uses the
// single-address template for a clean single property.

import { resolveProspectTz } from "./send-window";

export type CaseType = "single" | "multiple" | "zip" | "area";
export type AddressSource = "calendly" | "db_fallback" | "none";

export interface ClassifiedInput {
  caseType: CaseType;
  addressVariable: string | null;
  addressSource: AddressSource;
  ambiguous: boolean; // parse was uncertain — surface in the QA row
}

const STREET_START = /\b\d{1,6}\s+[A-Za-z]/; // "1442 Filbert", "88 Oak"
const ZIP = /\b\d{5}\b/g;

/**
 * Classify the setter's free-text listing field, with a DB area fallback.
 */
export function classifyListingInput(
  rawInput: string | null | undefined,
  fallbackArea?: string | null
): ClassifiedInput {
  const raw = (rawInput || "").trim();

  if (raw) {
    const streets = raw.match(new RegExp(STREET_START, "g")) || [];
    const zips = raw.match(ZIP) || [];

    if (streets.length >= 1) {
      // Split into address segments. Split on newline/semicolon/pipe/&/"and",
      // and on a comma only when it's immediately followed by a house number
      // (so "1442 Filbert St, San Francisco" stays one segment, but
      // "88 Oak Dr, 12 Birch Ln" splits).
      const segments = raw
        .split(/\s*(?:\r?\n|;|\||&|\band\b|,\s*(?=\d))\s*/i)
        .map((s) => s.trim())
        .filter(Boolean);
      const addrSegs = segments.filter((s) => STREET_START.test(s));
      const count = addrSegs.length || streets.length;
      const addressVariable = (addrSegs.length ? addrSegs : [raw]).join(", ");
      return {
        caseType: count >= 2 ? "multiple" : "single",
        addressVariable,
        addressSource: "calendly",
        ambiguous: addrSegs.length > 0 && addrSegs.length !== streets.length,
      };
    }

    if (zips.length >= 1) {
      return {
        caseType: "zip",
        addressVariable: zips.join(", "),
        addressSource: "calendly",
        ambiguous: false,
      };
    }

    // Something typed, but not a recognizable address or zip (e.g. a city name).
    return {
      caseType: "area",
      addressVariable: raw,
      addressSource: "calendly",
      ambiguous: true,
    };
  }

  // Blank field -> fall back to the prospect's metro from our DB.
  if (fallbackArea && fallbackArea.trim()) {
    return {
      caseType: "area",
      addressVariable: fallbackArea.trim(),
      addressSource: "db_fallback",
      ambiguous: false,
    };
  }

  return { caseType: "area", addressVariable: null, addressSource: "none", ambiguous: false };
}

/**
 * Deterministic "random" valid-email count in [250, 300], frozen per booking.
 * Seeded off the booking id so the number the rep QAs is exactly what sends,
 * and re-renders never drift. Only used for single/multiple address cases.
 */
export function frozenCount(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 250 + (Math.abs(h) % 51); // 250..300 inclusive
}

/** Whether this case uses a numeric count at all. */
export function usesCount(caseType: CaseType): boolean {
  return caseType === "single" || caseType === "multiple";
}

const CTA =
  "Are there any other active listings/sales or zip codes you want us to do beforehand? We might as well — happy to do it.";
const TAIL = "We can show you this more visually tomorrow.";
const GENERIC_COUNT = "There's a solid amount of valid emails we can hit.";

/**
 * One street address, taken straight from Calendly, with a parse we trust.
 * Multiple streets, zips, a city, a blank field, or an unsure parse are not
 * this — those bookings get the generic fallback.
 */
export function isCleanSingleAddress(input: {
  caseType: CaseType;
  addressSource: AddressSource;
  ambiguous: boolean;
  addressVariable?: string | null;
}): boolean {
  return (
    input.caseType === "single" &&
    input.addressSource === "calendly" &&
    !input.ambiguous &&
    Boolean(input.addressVariable && input.addressVariable.trim())
  );
}

export interface T1Args {
  caseType: CaseType;
  addressVariable: string | null;
  count?: number | null;
}

/**
 * Render the T-1 confirmation text. Leads with the address variable.
 */
export function renderT1({ caseType, addressVariable, count }: T1Args): string {
  const lead = addressVariable && addressVariable.trim() ? addressVariable.trim() : "The area we looked at";

  let countSentence: string;
  switch (caseType) {
    case "single":
      countSentence = `We have about ${count} valid emails, and 500+ if we expand the radius further.`;
      break;
    case "multiple":
      countSentence = `We have an average of about ${count} valid emails around each one, and 500+ if we expand the radius further.`;
      break;
    case "zip":
    case "area":
    default:
      countSentence = GENERIC_COUNT;
      break;
  }

  return `${lead} email counts are done. ${countSentence} ${TAIL} ${CTA}`;
}

/**
 * T-1 text when we will not name a property. Same tail and ask as the
 * address-specific text; the lead is "The property count is done" and the
 * count sentence does not invent a number for an address we didn't parse.
 */
export function renderT1Generic(): string {
  return `The property count is done. ${GENERIC_COUNT} ${TAIL} ${CTA}`;
}

/** Body the T-1 cron and the confirmations page actually send. */
export function t1MessageBody(cls: ClassifiedInput, count: number | null): string {
  if (isCleanSingleAddress(cls)) {
    return renderT1({ caseType: "single", addressVariable: cls.addressVariable, count });
  }
  return renderT1Generic();
}

// === ORIGINATION (instant reply when the setter creates the group) ===

export interface OriginationArgs {
  setterFirstName: string | null;
  dayLabel: string; // "today" | "tomorrow" | weekday name, prospect-local
  prospectFirstName: string; // firstNameOf() output — "there" when unknown
  // Time-matched (not phone-matched) booking: names come from a probably-right
  // booking, so drop BOTH — a wrong setter name would sit visibly contradicted
  // in the same thread. The day survives (protected by the exactly-one rule).
  generic?: boolean;
}

/**
 * Render the origination reply — fires seconds after the setter's handoff text
 * in a brand-new group. The ^ points up at the setter's message, which carries
 * the FAQ link, so this is text-only. Colin's locked wording (2026-09-09).
 */
export function renderOrigination({
  setterFirstName,
  dayLabel,
  prospectFirstName,
  generic,
}: OriginationArgs): string {
  const thanks = setterFirstName && !generic ? `Thanks ${setterFirstName},` : `Thanks,`;
  // firstNameOf falls back to "there" — "talk Tuesday there" reads wrong, drop it
  const name =
    !generic && prospectFirstName && prospectFirstName !== "there"
      ? ` ${prospectFirstName}`
      : "";
  return `${thanks} talk ${dayLabel}${name}. Definitely check out the FAQ^!`;
}

/**
 * "today" / "tomorrow" / weekday name for the demo, in the prospect's local
 * timezone. Falls back to ET like formatDemoTime.
 */
export function formatDemoDay(demoDate: Date, timezone?: string | null): string {
  const tz = timezone && timezone.trim() ? timezone : "America/New_York";
  const fmt = (d: Date, opts: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat("en-US", { ...opts, timeZone: tz }).format(d);
    } catch {
      return new Intl.DateTimeFormat("en-US", {
        ...opts,
        timeZone: "America/New_York",
      }).format(d);
    }
  };
  const key = (d: Date) => fmt(d, { year: "numeric", month: "2-digit", day: "2-digit" });
  const now = new Date();
  if (key(demoDate) === key(now)) return "today";
  if (key(demoDate) === key(new Date(now.getTime() + 24 * 60 * 60 * 1000))) return "tomorrow";
  return fmt(demoDate, { weekday: "long" });
}

export type DayOfVariant = "standard" | "again";

export interface DayOfArgs {
  variant: DayOfVariant;
  demoTimeLabel: string; // e.g. "10:00 AM PST"
  firstName: string;
}

/**
 * Render the day-of testimonial text. The testimonial video is attached
 * separately via media_url — the copy just references it.
 */
export function renderDayOf({ variant, demoTimeLabel, firstName }: DayOfArgs): string {
  if (variant === "again") {
    return `Dropping this again if you missed it last time — talk at ${demoTimeLabel}! Let me know you got the invite. Thanks.`;
  }
  return `Meant to send this yesterday — here's our Grassfed testimonial. Let me know you've got that invite for ${demoTimeLabel}! Thanks ${firstName}.`;
}

/** First name for the {first_name} variable. */
export function firstNameOf(prospectName: string): string {
  const n = (prospectName || "").trim().split(/\s+/)[0];
  return n || "there";
}

/**
 * Format a demo time in the prospect's local timezone, e.g. "10:00 AM PST".
 * A US/+1 number with a missing, invalid, or non-American zone falls back to
 * ET so a text never says "12:00 AM GMT+1". A trusted zone renders as-is.
 */
export function formatDemoTime(
  demoDate: Date,
  timezone?: string | null,
  phone?: string | null
): string {
  const { tz } = resolveProspectTz(timezone, phone);
  try {
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: tz,
      timeZoneName: "short",
    }).format(demoDate);
  } catch {
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/New_York",
      timeZoneName: "short",
    }).format(demoDate);
  }
}
