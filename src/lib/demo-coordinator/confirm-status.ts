// Coordinator "Confirmed" means Mia explicitly called and marked the prospect
// confirmed. Calendar RSVP, Calendly status, and inbound texts never flip it.
// Display, stats, and PATCH all go through these helpers so a live merge cannot
// invent a confirmation from inviteStatus or demoStatus.

export const MIA_CONFIRM_STATUSES = [
  "pending",
  "confirmed",
  "no_answer",
  "cancelled",
  "reschedule_requested",
] as const;

export type MiaConfirmStatus = (typeof MIA_CONFIRM_STATUSES)[number];

export function isMiaConfirmStatus(value: unknown): value is MiaConfirmStatus {
  return typeof value === "string" && (MIA_CONFIRM_STATUSES as readonly string[]).includes(value);
}

/**
 * Stored coordinator status, defaulting to pending. External signals are
 * accepted so callers can pass them, but they are ignored on purpose.
 */
export function coordinatorConfirmStatus(input: {
  storedConfirmStatus?: string | null;
  inviteStatus?: string | null;
  calendlyStatus?: string | null;
  inboundText?: string | null;
  demoStatus?: string | null;
}): string {
  void input.inviteStatus;
  void input.calendlyStatus;
  void input.inboundText;
  void input.demoStatus;
  const stored = input.storedConfirmStatus;
  if (stored && isMiaConfirmStatus(stored)) return stored;
  return "pending";
}

/** True only when Mia's stored coordinator status is confirmed. */
export function isMiaConfirmed(confirmStatus: string | null | undefined): boolean {
  return confirmStatus === "confirmed";
}

/**
 * PATCH may set confirmed only as Mia's explicit sidebar action. Call-log
 * outcome "confirmed" is the other allowed path (handled by the call route).
 * Auto sources are rejected.
 */
export function canApplyConfirmStatusPatch(input: {
  nextStatus: string;
  source?: string | null;
}): { ok: true } | { ok: false; error: "bad_status" | "auto_confirm_forbidden" } {
  if (!isMiaConfirmStatus(input.nextStatus)) return { ok: false, error: "bad_status" };
  if (input.nextStatus !== "confirmed") return { ok: true };
  const source = (input.source || "sidebar").toLowerCase();
  if (
    source === "gcal" ||
    source === "calendar" ||
    source === "invite" ||
    source === "calendly" ||
    source === "sendblue" ||
    source === "text" ||
    source === "sms" ||
    source === "cron" ||
    source === "sync"
  ) {
    return { ok: false, error: "auto_confirm_forbidden" };
  }
  return { ok: true };
}

/** Subtle non-confirmed hint for the drill-down. Never a Confirmed badge. */
export function inviteHint(inviteStatus: string | null | undefined): string | null {
  if (inviteStatus === "accepted") return "Calendar invite accepted";
  if (inviteStatus === "declined") return "Calendar invite declined";
  if (inviteStatus === "tentative") return "Calendar invite tentative";
  return null;
}
