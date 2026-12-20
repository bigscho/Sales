// Inbound reschedule/cancel intent detection for prospect texts. Pure string
// logic — the SendBlue webhook calls this on inbound non-reaction group
// messages only. Deliberately conservative: a false "reschedule" puts noise on
// the coordinator's queue, but the queue is human-reviewed, so common phrasings
// are matched while pure pleasantries ("can't wait", "running late") are not.

const CANCEL_PATTERNS: RegExp[] = [
  /\bcancel\b/i,
  /\bcancelled\b/i,
  /\bcanceled\b/i,
  /\bnot going to make\b/i,
  /\bwon'?t be able to make\b/i,
];

const RESCHEDULE_PATTERNS: RegExp[] = [
  /\breschedule\b/i,
  /\brescheduling\b/i,
  /\bpostpone\b/i,
  /\bpush back\b/i,
  /\bmove (it|our|the) (call|demo|meeting|time)\b/i,
  /\bcan'?t make (it|the|our|today|tomorrow)\b/i,
  /\bcannot make\b/i,
  /\bneed to change\b/i,
  /\bdifferent time\b/i,
  /\banother time\b/i,
];

/**
 * "cancel" | "reschedule" | null for an inbound prospect message.
 * Explicit negatives return null by construction: "running late", "confirmed",
 * "looking forward to it", "can't wait", and "see you then" match none of the
 * positive patterns above ("can't wait" is not "can't make ...") — unless the
 * message ALSO carries a real move/cancel phrase, which then wins.
 */
export function detectRescheduleIntent(text: string | null | undefined): "cancel" | "reschedule" | null {
  if (!text || typeof text !== "string") return null;
  const t = text.trim();
  if (!t) return null;
  if (CANCEL_PATTERNS.some((re) => re.test(t))) return "cancel";
  if (RESCHEDULE_PATTERNS.some((re) => re.test(t))) return "reschedule";
  return null;
}
