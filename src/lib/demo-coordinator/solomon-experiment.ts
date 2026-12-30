// Temporary experiment: Solomon Gerges confirms the demos he booked.
// Mia's Confirms list hides those rows; a separate Solomon tab holds them
// (tomorrow's confirms + today's demos). Turn the experiment off in ONE
// place: set SOLOMON_EXPERIMENT.enabled to false and deploy. Optional env
// override SOLOMON_CONFIRMS_EXPERIMENT=false|true wins when set. No end date.

import {
  normalizeBookedByName,
  resolveSetterAlias,
} from "@/lib/setter-aliases";

export const SOLOMON_EXPERIMENT = {
  /** Flip to false to restore Mia's original Confirms list. */
  enabled: true,
  setterId: "setter-solomon",
  setterName: "Solomon Gerges",
  tabLabel: "Solomon",
  /**
   * Hidden typo row that absorbed some of his bookings in production.
   * Name on that row is "Solonon".
   */
  extraSetterIds: ["cmtyj54110001l704l49bqppf"] as const,
  extraNames: ["Solonon"] as const,
  /**
   * Optional Missive identity hints. Email is unknown, so name matching is
   * the default. Used only to open the Solomon tab first for that viewer.
   */
  missiveEmails: [] as readonly string[],
  missiveNameHints: ["solomon"] as const,
  /**
   * Bump this integer to revoke every outstanding private Solomon link.
   * The link token is derived from SESSION_SECRET + this version, so no
   * Vercel env var or migration is required.
   */
  linkVersion: 1,
};

type EnvLike = { [key: string]: string | undefined };

/** True when the experiment is on. Env override wins; otherwise the in-repo flag. */
export function solomonExperimentEnabled(env: EnvLike = process.env): boolean {
  const raw = env.SOLOMON_CONFIRMS_EXPERIMENT?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "off") return false;
  if (raw === "true" || raw === "1" || raw === "on") return true;
  return SOLOMON_EXPERIMENT.enabled;
}

function namesMatchSolomon(value: string | null | undefined): boolean {
  if (!value || !value.trim()) return false;
  const typed = normalizeBookedByName(value);
  if (typed === normalizeBookedByName(SOLOMON_EXPERIMENT.setterName)) return true;
  if (SOLOMON_EXPERIMENT.extraNames.some((name) => normalizeBookedByName(name) === typed)) {
    return true;
  }
  const aliased = resolveSetterAlias(value);
  return !!aliased && normalizeBookedByName(aliased) === normalizeBookedByName(SOLOMON_EXPERIMENT.setterName);
}

export interface SolomonIdentityInput {
  setterId?: string | null;
  setterName?: string | null;
  bookedBy?: string | null;
}

/**
 * True when this demo was booked by Solomon. Booking setter wins; live
 * "Booked by" text is the fallback for calendar rows with no DB booking yet.
 * No setter / another setter → false (stays on Mia's list).
 */
export function isSolomonOwnedDemo(
  input: SolomonIdentityInput,
  env: EnvLike = process.env
): boolean {
  if (!solomonExperimentEnabled(env)) return false;
  const id = input.setterId?.trim();
  if (
    id &&
    (id === SOLOMON_EXPERIMENT.setterId ||
      (SOLOMON_EXPERIMENT.extraSetterIds as readonly string[]).includes(id))
  ) {
    return true;
  }
  if (namesMatchSolomon(input.setterName)) return true;
  if (namesMatchSolomon(input.bookedBy)) return true;
  return false;
}

/** Pull Calendly "Booked by" from invitee Q&A (question contains "booked"). */
export function bookedByFromQna(
  qna: Array<{ question?: string | null; answer?: string | null }> | null | undefined
): string | null {
  if (!Array.isArray(qna)) return null;
  for (const q of qna) {
    if ((q.question || "").toLowerCase().includes("booked")) {
      const answer = q.answer?.trim();
      if (answer) return answer;
    }
  }
  return null;
}

/** Pull GCal "Booked by: …" from the event description. */
export function bookedByFromDescription(description: string | null | undefined): string | null {
  const match = (description || "").match(/Booked by:\s*(.+)/i);
  const value = match?.[1]?.trim();
  return value || null;
}

/** True when the Missive viewer looks like Solomon (name hint; email if configured). */
export function missiveViewerIsSolomon(user: {
  email?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  name?: string | null;
  display_name?: string | null;
} | null | undefined): boolean {
  if (!user) return false;
  const email = (user.email || "").trim().toLowerCase();
  if (email && SOLOMON_EXPERIMENT.missiveEmails.some((e) => e.toLowerCase() === email)) {
    return true;
  }
  const hay = [user.first_name, user.last_name, user.name, user.display_name]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (!hay) return false;
  return SOLOMON_EXPERIMENT.missiveNameHints.some((hint) => hay.includes(hint.toLowerCase()));
}

export function partitionSolomonItems<T extends { solomonOwned?: boolean }>(
  items: T[],
  env: EnvLike = process.env
): { mia: T[]; solomon: T[] } {
  if (!solomonExperimentEnabled(env)) return { mia: items, solomon: [] };
  const mia: T[] = [];
  const solomon: T[] = [];
  for (const item of items) {
    if (item.solomonOwned) solomon.push(item);
    else mia.push(item);
  }
  return { mia, solomon };
}
