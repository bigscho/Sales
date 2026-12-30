// Shared change signals for linked demo mail and texts. Classify only the
// sender's own words. The caller checks booking state, client and team identity.

const CANCEL_PATTERNS: RegExp[] = [
  /\bcancel(?:ing|ling)?\b/i,
  /\b(?:i (?:must |have to |need to )?decline|declining (?:the|this|my|our) (?:demo|appointment|invitation))\b/i,
  /\bcancelled\b/i,
  /\bcanceled\b/i,
  /\b(?:not going to make|won'?t be (?:there|in attendance)|won'?t make it)\b/i,
  /\bwon'?t be able to make\b/i,
];

const RESCHEDULE_PATTERNS: RegExp[] = [
  /\b(?:reschedule|rebook)\b/i,
  /\b(?:can(?:not|'?t)|won'?t be able to|(?:am |will be )?unable to|not (?:going to|gonna) be able to) (?:attend|make it|meet|join|do (?:today|tomorrow|that time))\b/i,
  /\b(?:that (?:day|time)|today|tomorrow|it|[0-9]{1,2}(?::\d{2})?\s?[ap]m) (?:won'?t|doesn'?t) work\b/i,
  /\b(?:can|could|would) (?:we|you) (?:move|switch|change|push) (?:it|this|us|to|(?:my|our|the) (?:demo|call|appointment|appt|meeting|time|date))\b/i,
  /\b(?:need|have) to (?:move|push) (?:it|this|our|the|my|to)\b/i,
  /\b(?:can|could) we (?:do|meet|try) .{1,36}\binstead\b/i,
  /\b(?:have|got) (?:a |an )?(?:scheduling )?conflict\b/i,
  /\brescheduling\b/i,
  /\b(?:can|could|would) (?:we|you) (?:do|meet|talk|start|call) (?:a (?:little|bit) )?(?:later|earlier)\b/i,
  /\b(?:please |let's |can we |could we |need to )(?:move|push|switch|shift) (?:it |this |us |our (?:call|demo|appointment) )?(?:to|back|up|until|out)\b/i,
  /\b(?:won't|will not|can't|cannot|unable to) (?:be able to )?(?:make (?:my|our|it|the)|attend|be there)\b/i,
  /\b(?:can(?:not|'?t)|won'?t be able to) (?:do|make) (?:\d|monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i,
  /\bpostpone\b/i,
  /\bpush back\b/i,
  /\bmove (it|our|the) (call|demo|meeting|time)\b/i,
  /\bcan'?t make (it|the|our|today|tomorrow)\b/i,
  /\bcannot make\b/i,
  /\bneed to change (?:it|this|(?:(?:our|the|my) )?(?:time|date|appt|appointment|demo|call|meeting))\b/i,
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
  // Ignore boilerplate, completed changes and negations without losing a
  // new request in a different clause ("don't cancel, let's reschedule").
  const t = text.trim().replace(/[’‘]/g, "'")
    .replace(/\b(?:if you (?:ever )?(?:need|want) to|(?:click|tap) (?:here )?to) (?:cancel|reschedule)(?: (?:or|and) (?:cancel|reschedule))?\b/gi, "")
    .replace(/\b(?:already|no need to|(?:do not|don'?t)(?: (?:need|want|have) to)?|not (?:going to|trying to))\s+(?:cancel(?:l?ed)?|reschedul(?:e|ed)|rebook(?:ed)?)\b/gi, "")
    .replace(/\b(?:cancel(?:l?ed|l?ing)?|change) (?:my |the |our |this )?(?:listing|address|subscription|account|service|campaign|phone number|membership|plan)\b/gi, "")
    .replace(/\b(?:thanks|thank you) for (?:rescheduling|rebooking|moving|changing|cancell?ing)\b/gi, "")
    .replace(/\b(?:cancel|reschedule) (?:link|button|policy)\b/gi, "");
  if (!t) return null;
  if (CANCEL_PATTERNS.some((re) => re.test(t))) return "cancel";
  if (RESCHEDULE_PATTERNS.some((re) => re.test(t))) return "reschedule";
  return null;
}
