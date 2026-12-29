// Grassfed team / closer / SendBlue line numbers. These appear in prospect
// iMessage groups and must never be treated as the prospect's identity.

import { formatPhoneDisplay, normalizePhone10 } from "./keys";

/** Known Grassfed team numbers observed in live SendBlue groups. */
export const BUILTIN_GRASSFED_TEAM_PHONES = [
  "2109192134", // +12109192134 — appears in hundreds of prospect groups
  "3146069133", // +13146069133
  "3137683591", // SendBlue AI Agent line +13137683591
  "7742758299", // closer line used by the email filter
  "7742758987", // second closer line, in 1,000+ prospect groups
] as const;

export interface TeamPhoneDirectory {
  phones: Set<string>;
  /** Optional closer first name keyed by last-10 phone. */
  closerByPhone: Map<string, string>;
}

function addPhone(set: Set<string>, value: string | null | undefined): void {
  const ten = normalizePhone10(value);
  if (ten) set.add(ten);
}

function parseCloserPhoneEnv(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const part of raw.split(/[;,\n]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, phone] = trimmed.includes(":")
      ? trimmed.split(":", 2)
      : trimmed.includes("=")
        ? trimmed.split("=", 2)
        : [null, trimmed];
    const ten = normalizePhone10(phone);
    if (!ten) continue;
    const label = (name || "").trim();
    if (label) map.set(ten, label.split(/\s+/)[0] || label);
  }
  return map;
}

export function teamPhoneDirectory(
  env: { [key: string]: string | undefined } = process.env
): TeamPhoneDirectory {
  const phones = new Set<string>(BUILTIN_GRASSFED_TEAM_PHONES);
  addPhone(phones, env.SENDBLUE_LINE_NUMBER);
  for (const extra of String(env.GRASSFED_TEAM_PHONES || "").split(/[;,\s]+/)) {
    addPhone(phones, extra);
  }
  const closerByPhone = parseCloserPhoneEnv(env.GRASSFED_CLOSER_PHONES);
  for (const ten of closerByPhone.keys()) phones.add(ten);
  return { phones, closerByPhone };
}

export function isGrassfedTeamPhone(
  phone: string | number | null | undefined,
  directory: TeamPhoneDirectory = teamPhoneDirectory()
): boolean {
  const ten = normalizePhone10(phone);
  return !!ten && directory.phones.has(ten);
}

/** Flatten a stored SendBlue participants JSON blob into unique handles. */
export function parseParticipantHandles(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    if (value == null) return;
    const text = String(value).trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  try {
    push(JSON.parse(raw));
  } catch {
    for (const part of raw.split(/[,\s]+/)) push(part);
  }
  return out;
}

/** Prospect-side phones from a group roster, excluding Grassfed team numbers. */
export function prospectPhonesFromGroup(
  group: { prospectPhone?: string | null; participants?: string | null },
  directory: TeamPhoneDirectory = teamPhoneDirectory()
): string[] {
  const phones: string[] = [];
  const seen = new Set<string>();
  const consider = (value: string | null | undefined) => {
    const ten = normalizePhone10(value);
    if (!ten || seen.has(ten) || directory.phones.has(ten)) return;
    seen.add(ten);
    phones.push(ten);
  };
  consider(group.prospectPhone);
  for (const handle of parseParticipantHandles(group.participants)) consider(handle);
  return phones;
}

export function formatUnknownTextThread(phone: string | null | undefined): string {
  const display = formatPhoneDisplay(phone);
  return display ? `Text thread ${display}` : "Text thread";
}
