// Display titles for SendBlue group threads in Missive. Mia navigates the
// conversation list by lead name, so subjects and sender names must never be
// raw phone numbers or opaque group ids when a booking/demo/contact name exists.

const PHONE_LIKE = /^\+?\(?\d[\d\s().-]{6,}$/;
const GROUP_LIKE = /^(grp[_-]?|sb-group:|group[_-])/i;

export function looksLikePhoneNumber(value: string | null | undefined): boolean {
  const raw = String(value ?? "").trim();
  if (!raw) return false;
  const digits = raw.replace(/\D/g, "");
  return digits.length >= 10 && PHONE_LIKE.test(raw);
}

export function looksLikeGroupId(value: string | null | undefined): boolean {
  const raw = String(value ?? "").trim();
  if (!raw) return false;
  if (GROUP_LIKE.test(raw)) return true;
  // SendBlue group ids are typically opaque hex/uuid-like tokens, not names.
  return /^[a-f0-9-]{16,}$/i.test(raw) && !/\s/.test(raw);
}

/** Clean a candidate lead name; null when it is empty, a phone, or a group id. */
export function cleanLeadName(value: string | null | undefined): string | null {
  const name = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!name) return null;
  if (looksLikePhoneNumber(name) || looksLikeGroupId(name)) return null;
  if (name.toLowerCase() === "unknown" || name.toLowerCase() === "unknown (text thread)") {
    return null;
  }
  return name;
}

/**
 * Conversation subject / display title. Prefer "Jane Doe · Demo" when the
 * lead's full name is known; otherwise null so callers do not stamp a phone.
 */
export function formatSendblueThreadTitle(leadName: string | null | undefined): string | null {
  const name = cleanLeadName(leadName);
  if (!name) return null;
  return `${name} · Demo`;
}

/** Sender display name for an inbound prospect message. */
export function formatSendblueSenderName(
  leadName: string | null | undefined,
  fallback = "Prospect"
): string {
  return cleanLeadName(leadName) || fallback;
}

/** Pick the first usable lead name from booking / demo / coordinator / contact. */
export function pickLeadName(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    const cleaned = cleanLeadName(candidate);
    if (cleaned) return cleaned;
  }
  return null;
}
