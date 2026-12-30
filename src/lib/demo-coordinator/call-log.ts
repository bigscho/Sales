// Outcome-gated 3-call cadence log. Pure list operations — the PATCH route
// wraps them in a transaction so concurrent taps can never exceed 3 entries,
// and callAttempts is always recomputed from the log (never incremented).

export const MAX_CALLS = 3;

export const CALL_OUTCOMES = [
  "confirmed",
  "vm",
  "no_answer",
  "call_back",
  "reschedule",
  "cancelled",
  "wrong_number",
] as const;

export type CallOutcome = (typeof CALL_OUTCOMES)[number];

export interface CallLogEntry {
  n: number; // 1-based position, always contiguous
  at: string; // ISO8601
  outcome: CallOutcome;
  /** Who logged the call. "solomon" marks the confirmation experiment. */
  by?: string;
}

export function isCallOutcome(value: unknown): value is CallOutcome {
  return typeof value === "string" && (CALL_OUTCOMES as readonly string[]).includes(value);
}

/** Parse an untrusted stored callLog JSON value into a clean, renumbered list. */
export function normalizeCallLog(raw: unknown): CallLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: CallLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const at = (item as { at?: unknown }).at;
    const outcome = (item as { outcome?: unknown }).outcome;
    const byRaw = (item as { by?: unknown }).by;
    if (typeof at !== "string" || !isCallOutcome(outcome)) continue;
    const by = typeof byRaw === "string" && byRaw.trim() ? byRaw.trim().slice(0, 40) : undefined;
    entries.push({ n: entries.length + 1, at, outcome, ...(by ? { by } : {}) });
    if (entries.length >= MAX_CALLS) break;
  }
  return entries;
}

export type CallLogAction =
  | { type: "logCall"; outcome: CallOutcome; at: string; by?: string }
  | { type: "editCall"; n: number; outcome: CallOutcome }
  | { type: "removeCall"; n: number };

export type CallLogResult =
  | { ok: true; log: CallLogEntry[]; attempts: number }
  | { ok: false; error: "max_calls" | "bad_index" | "bad_outcome" };

/** Apply one action. Enforces the 3-call cap and keeps numbering contiguous. */
export function applyCallAction(current: CallLogEntry[], action: CallLogAction): CallLogResult {
  const log = normalizeCallLog(current);
  if (action.type === "logCall") {
    if (!isCallOutcome(action.outcome)) return { ok: false, error: "bad_outcome" };
    if (log.length >= MAX_CALLS) return { ok: false, error: "max_calls" };
    const by = typeof action.by === "string" && action.by.trim() ? action.by.trim().slice(0, 40) : undefined;
    const next = [...log, { n: log.length + 1, at: action.at, outcome: action.outcome, ...(by ? { by } : {}) }];
    return { ok: true, log: next, attempts: next.length };
  }
  if (action.type === "editCall") {
    if (!isCallOutcome(action.outcome)) return { ok: false, error: "bad_outcome" };
    const idx = log.findIndex((e) => e.n === action.n);
    if (idx === -1) return { ok: false, error: "bad_index" };
    const next = log.map((e, i) => (i === idx ? { ...e, outcome: action.outcome } : e));
    return { ok: true, log: next, attempts: next.length };
  }
  // removeCall — undo. Renumber so pills stay 1..N.
  const idx = log.findIndex((e) => e.n === action.n);
  if (idx === -1) return { ok: false, error: "bad_index" };
  const next = log.filter((_, i) => i !== idx).map((e, i) => ({ ...e, n: i + 1 }));
  return { ok: true, log: next, attempts: next.length };
}

/**
 * confirmStatus implied by a call outcome (also used by "Set status" without
 * logging a call). vm / no_answer / call_back / wrong_number all read as
 * "reached out, not confirmed" — the card stays in the needs-a-call section
 * until it is confirmed, rescheduled, cancelled, or out of calls.
 */
export function outcomeToConfirmStatus(
  outcome: CallOutcome
): "confirmed" | "no_answer" | "cancelled" | "reschedule_requested" {
  switch (outcome) {
    case "confirmed":
      return "confirmed";
    case "reschedule":
      return "reschedule_requested";
    case "cancelled":
      return "cancelled";
    default:
      return "no_answer";
  }
}
