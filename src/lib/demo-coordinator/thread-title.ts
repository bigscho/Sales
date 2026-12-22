// Display titles for SendBlue group threads in Missive. Mia navigates the
// conversation list by lead name, so subjects and sender names must never be
// raw phone numbers or opaque group ids when a booking/demo/contact name exists.

import { normalizePhone10 } from "./keys";
import { preferProspectDisplayName } from "./prospect-name";
import {
  isGrassfedTeamPhone,
  teamPhoneDirectory,
  type TeamPhoneDirectory,
} from "./team-phones";

const PHONE_LIKE = /^\+?\(?\d[\d\s().-]{6,}$/;
const GROUP_LIKE = /^(grp[_-]?|sb-group:|group[_-])/i;
const ET = "America/New_York";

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
  const preferred = preferProspectDisplayName(value);
  const name = preferred === "Unknown" ? String(value ?? "").replace(/\s+/g, " ").trim() : preferred;
  if (!name || name === "Unknown") return null;
  if (looksLikePhoneNumber(name) || looksLikeGroupId(name)) return null;
  const lower = name.toLowerCase();
  if (lower === "unknown" || lower === "unknown (text thread)" || lower.startsWith("text thread")) {
    return null;
  }
  return name;
}

export interface ThreadTitleMeta {
  demoDate?: Date | string | null;
  closerName?: string | null;
}

function formatDemoWhen(demoDate: Date | string | null | undefined): string | null {
  if (!demoDate) return null;
  const date = demoDate instanceof Date ? demoDate : new Date(demoDate);
  if (Number.isNaN(date.getTime())) return null;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "short" }).format(date);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: ET,
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
  return `${weekday} ${time}`;
}

/**
 * Conversation subject / display title. Always returns a human subject so
 * Missive never falls back to a raw phone list.
 * Examples: "Mary Murray · Demo Tue 2:30 PM · Matthew", "Mary Murray · Demo",
 * "SendBlue demo thread".
 */
export function formatSendblueThreadTitle(
  leadName: string | null | undefined,
  meta: ThreadTitleMeta = {}
): string {
  const name = cleanLeadName(leadName);
  if (!name) return "SendBlue demo thread";
  const when = formatDemoWhen(meta.demoDate);
  const closer = (meta.closerName || "").trim().split(/\s+/)[0] || null;
  if (when && closer) return `${name} · Demo ${when} · ${closer}`;
  if (when) return `${name} · Demo ${when}`;
  return `${name} · Demo`;
}

/** Sender display name for an inbound prospect message. */
export function formatSendblueSenderName(
  leadName: string | null | undefined,
  fallback = "Prospect"
): string {
  return cleanLeadName(leadName) || fallback;
}

export interface InboundSenderMeta {
  prospectName?: string | null;
  prospectPhone?: string | null;
  closerName?: string | null;
}

/**
 * Name an inbound SendBlue message by the actual sender number. Team numbers
 * never inherit the prospect's name.
 */
export function formatInboundSenderName(
  fromId: string | null | undefined,
  meta: InboundSenderMeta,
  directory: TeamPhoneDirectory = teamPhoneDirectory()
): string {
  const fromTen = normalizePhone10(fromId);
  const prospectTen = normalizePhone10(meta.prospectPhone);
  // Team / closer / SendBlue line numbers never inherit a prospect name.
  if (fromTen && isGrassfedTeamPhone(fromTen, directory)) {
    return "Grassfed Team";
  }
  if (fromTen && prospectTen && fromTen === prospectTen) {
    return formatSendblueSenderName(meta.prospectName);
  }
  const groupName = cleanLeadName(meta.prospectName);
  if (groupName) return `${formatSendblueSenderName(groupName)} (group)`;
  return "Prospect";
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
