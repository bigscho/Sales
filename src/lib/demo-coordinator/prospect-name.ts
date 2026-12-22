// Display names for coordinator rows. Calendly sometimes stores the email
// local-part ("allison.whittaker") as the invitee name.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HANDLE_RE = /^[a-z0-9]+([._-][a-z0-9]+)+$/i;

export function looksLikeEmailHandle(value: string | null | undefined): boolean {
  const raw = String(value ?? "").trim();
  if (!raw) return false;
  if (EMAIL_RE.test(raw)) return true;
  if (/\s/.test(raw)) return false;
  return HANDLE_RE.test(raw);
}

function titleCaseToken(token: string): string {
  if (!token) return token;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/** "allison.whittaker" / "allison.whittaker@outlook.com" → "Allison Whittaker". */
export function humanizeProspectName(value: string | null | undefined): string | null {
  const raw = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return null;
  const local = EMAIL_RE.test(raw) ? raw.slice(0, raw.indexOf("@")) : raw;
  if (!looksLikeEmailHandle(raw) && !EMAIL_RE.test(raw)) return raw;
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length === 0) return raw;
  return parts.map(titleCaseToken).join(" ");
}

function isRealPersonName(value: string | null | undefined): boolean {
  const raw = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return false;
  if (looksLikeEmailHandle(raw) || EMAIL_RE.test(raw)) return false;
  if (/^\+?\d[\d\s().-]{6,}$/.test(raw)) return false;
  return /[a-zA-Z]/.test(raw);
}

/**
 * Prefer a real booking/contact name; otherwise humanize a raw email handle.
 */
export function preferProspectDisplayName(
  ...candidates: Array<string | null | undefined>
): string {
  for (const candidate of candidates) {
    if (isRealPersonName(candidate)) return String(candidate).replace(/\s+/g, " ").trim();
  }
  for (const candidate of candidates) {
    const humanized = humanizeProspectName(candidate);
    if (humanized) return humanized;
  }
  return "Unknown";
}
