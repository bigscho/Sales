// Exact Eastern-day helpers for the demo coordinator. Unlike the legacy
// etDayRange(offsetDays) in confirmations/worklist.ts (fixed 24h offsets, off
// by an hour on DST days — deliberately left untouched), these compute the real
// UTC instants of Eastern midnights, so a 23-hour spring-forward day and a
// 25-hour fall-back day both map every demo to its correct ET calendar date.

const ET = "America/New_York";

/** YYYY-MM-DD of `date` in America/New_York. */
export function etDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Use the provider's event day, even for retries delivered after midnight. */
export function isCurrentCoordinatorDay(at: Date, now: Date): boolean {
  return Number.isFinite(+at) && etDateString(at) === etDateString(now);
}

/** Short ET weekday name ("Mon", "Sat") for a YYYY-MM-DD ET calendar date. */
export function etWeekdayShort(ymd: string): string {
  const { startUtc } = etDayBoundsUtc(ymd);
  return new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "short" }).format(startUtc);
}

/** Shift a YYYY-MM-DD calendar date by whole days (pure calendar math, no tz). */
export function shiftYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(
    t.getUTCDate()
  ).padStart(2, "0")}`;
}

/** UTC instant of midnight at the start of the Eastern calendar day `ymd`. */
function easternMidnightUtc(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  // Midnight ET is always UTC-5 (EST) or UTC-4 (EDT) — DST flips at 2 AM local,
  // never at midnight — so exactly one of these candidates formats back to
  // `ymd 00:00` in the ET zone.
  for (const hour of [4, 5]) {
    const candidate = new Date(Date.UTC(y, m - 1, d, hour, 0, 0));
    if (etDateString(candidate) !== ymd) continue;
    const clock = new Intl.DateTimeFormat("en-US", {
      timeZone: ET,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(candidate);
    const hh = clock.find((p) => p.type === "hour")?.value;
    const mm = clock.find((p) => p.type === "minute")?.value;
    if ((hh === "00" || hh === "24") && mm === "00") return candidate;
  }
  return new Date(Date.UTC(y, m - 1, d, 5, 0, 0));
}

/**
 * Exact UTC window covering the Eastern calendar day `ymd`:
 * [00:00:00 ET on ymd, 00:00:00 ET on the next ET calendar date).
 * Never a fixed 24h — spring-forward days are 23h and fall-back days are 25h.
 */
export function etDayBoundsUtc(ymd: string): { startUtc: Date; endUtc: Date } {
  return {
    startUtc: easternMidnightUtc(ymd),
    endUtc: easternMidnightUtc(shiftYmd(ymd, 1)),
  };
}

export interface NextDemoDay {
  targetYmd: string;
  /** Short weekday names of the demo-less ET days skipped before the target (e.g. ["Sat", "Sun"]). */
  skippedDays: string[];
}

/**
 * Smart Next Demo Day: the first ET calendar date after today (+1 to +7) with
 * at least one active live demo. No demos anywhere in the window → fall back
 * to +1 (plain tomorrow) with no skips reported.
 */
export function resolveNextDemoDay(now: Date, hasDemoOnDate: (ymd: string) => boolean): NextDemoDay {
  const today = etDateString(now);
  const skipped: string[] = [];
  for (let offset = 1; offset <= 7; offset++) {
    const ymd = shiftYmd(today, offset);
    if (hasDemoOnDate(ymd)) return { targetYmd: ymd, skippedDays: skipped };
    skipped.push(etWeekdayShort(ymd));
  }
  return { targetYmd: shiftYmd(today, 1), skippedDays: [] };
}

/** Valid YYYY-MM-DD guard for user-supplied ?day= params. */
export function isValidYmd(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  return y >= 2000 && y <= 2100;
}
