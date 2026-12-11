// Calendly's invitee.created webhook sometimes arrives before Google Calendar
// has created the event, so resource.calendar_event.external_id is null
// (Mate Granic, 2026-12-11: webhook 2.4s after booking, id present on a later
// API read). A short bounded re-fetch fills googleEventId when it appears.
// A still-null id or a failed call leaves the booking unlinked; the rest of
// the webhook still commits.

/** Pause between re-fetches. 400+800+1200 = 2.4s, the window that missed Mate's id. */
export const CALENDLY_EXTERNAL_ID_RETRY_DELAYS_MS = [400, 800, 1200];

/** Hard cap on retry sleeps so the webhook stays well under Vercel's function timeout. */
export const CALENDLY_EXTERNAL_ID_MAX_WAIT_MS = 2500;

export type CalendlyScheduledEventFetch = (
  eventUri: string
) => Promise<{ ok: boolean; externalId: string | null }>;

export async function resolveCalendlyGoogleEventId(opts: {
  initialExternalId: string | null | undefined;
  eventUri: string | null | undefined;
  tokenConfigured: boolean;
  fetchEvent: CalendlyScheduledEventFetch;
  sleep?: (ms: number) => Promise<void>;
  delaysMs?: number[];
  maxWaitMs?: number;
}): Promise<string | null> {
  const initial = opts.initialExternalId?.trim() || null;
  if (initial) return initial;
  if (!opts.tokenConfigured || !opts.eventUri) return null;

  const delays = opts.delaysMs ?? CALENDLY_EXTERNAL_ID_RETRY_DELAYS_MS;
  const maxWait = opts.maxWaitMs ?? CALENDLY_EXTERNAL_ID_MAX_WAIT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  let waited = 0;
  for (const delay of delays) {
    const slice = Math.min(delay, maxWait - waited);
    if (slice <= 0) break;
    await sleep(slice);
    waited += slice;
    try {
      const result = await opts.fetchEvent(opts.eventUri);
      const id = result.ok ? result.externalId?.trim() || null : null;
      if (id) return id;
    } catch {
      // Calendly blip: keep trying until the budget is spent, then leave the id null.
    }
  }
  return null;
}
