// Setters sometimes type shorthand into the Calendly "Booked by" field
// instead of their full name (Solomon types "SG", Cal types "Cal"). A
// case-insensitive `contains` lookup with no ordering then either misses
// (shorthand is not a substring of the full name) or hits the wrong row
// ("Cal" is a substring of the junk setter "Calendly"). Known shorthand is
// resolved here, and `pickSetterForBookedBy` applies it with a fixed rank:
// exact alias/name, then active leaderboard-visible setters, then any
// substring. Every free-text setter path must use that ranker.
//
// Keys: the shorthand, lowercase, internal whitespace collapsed.
// Values: the EXACT TeamMember.name in the DB.
// Matching is whole-string — "SG" resolves, "sgt pepper" does not.

const SETTER_ALIASES: Record<string, string> = {
  sg: "Solomon Gerges",
  // Known self-typos of Solomon's last name (each once auto-created a junk
  // excludeFromLeaderboard row that silently absorbed his bookings).
  "solomon gergs": "Solomon Gerges",
  "solomon gerget": "Solomon Gerges",
  // Athan Pohlman — bare first name & initials. "AP" is not a substring of
  // "Athan Pohlman", so the alias is the only way those resolve.
  athan: "Athan Pohlman",
  ap: "Athan Pohlman",
  // Chris Card — name, initials, and the old wrong last name "Carr".
  // There is no setter named Chris Carr. Without an exact alias, "chris"
  // substring-matches the setter "Christian" (and "Chriszel"). "cc" is not a
  // substring of "Chris Card", so it only resolves here.
  chris: "Chris Card",
  "chris c": "Chris Card",
  "chris carr": "Chris Card",
  "chris card": "Chris Card",
  cc: "Chris Card",
  // Cal McAuliffe. Bare "Cal" is a substring of the junk setter "Calendly",
  // and an unordered contains lookup credited his bookings to that row.
  cal: "Cal McAuliffe",
  "cal m": "Cal McAuliffe",
  "cal mcauliffe": "Cal McAuliffe",
  // Kai Johnson — "Jonson" typo auto-created a junk excludeFromLeaderboard row
  // that absorbed his first booking (2026-11-30). "kj" has no substring match.
  "kai jonson": "Kai Johnson",
  kj: "Kai Johnson",
  // Jett Ellis — the roster name is "Jett". Typing the full name auto-created
  // a junk excludeFromLeaderboard row (2026-12-21) that then won every later
  // exact match, so his bookings never reached setter-jett. Alias first so
  // that hidden duplicate cannot override the real row.
  "jett ellis": "Jett",
};

export interface SetterCandidate {
  id: string;
  name: string;
  isActive: boolean;
  excludeFromLeaderboard: boolean;
  role?: string;
}

/** Trim, lowercase, and collapse internal whitespace. */
export function normalizeBookedByName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export function resolveSetterAlias(name: string | null): string | null {
  if (!name) return name;
  return SETTER_ALIASES[normalizeBookedByName(name)] ?? name;
}

export function isKnownSetterAlias(name: string | null | undefined): boolean {
  if (!name || !name.trim()) return false;
  return Object.prototype.hasOwnProperty.call(SETTER_ALIASES, normalizeBookedByName(name));
}

/**
 * Name to store on an auto-created excluded setter, or null when this text
 * must not mint a row. Known aliases never auto-create: if Cal McAuliffe or
 * Chris Card is missing, the booking stays unattributed instead of spawning
 * a junk row named "Cal" or "Chris Carr".
 */
export function setterNameForAutoCreate(name: string | null | undefined): string | null {
  if (!name || !name.trim()) return null;
  if (isKnownSetterAlias(name)) return null;
  return name.trim().replace(/\s+/g, " ");
}

function isSetterRole(candidate: SetterCandidate): boolean {
  return !candidate.role || candidate.role === "setter";
}

function activeVisible(candidate: SetterCandidate): boolean {
  return candidate.isActive && !candidate.excludeFromLeaderboard;
}

// Prefer a whole-token / prefix hit over a mid-word substring ("Cal McAuliffe"
// beats "Calendly" for "cal"), then a leaderboard setter, then a stable id so
// the winner does not depend on database row order.
function compareCandidates(query: string) {
  const tokenScore = (candidate: SetterCandidate) => {
    const name = normalizeBookedByName(candidate.name);
    if (name === query) return 0;
    if (name.startsWith(`${query} `)) return 1;
    const tokens = name.split(" ");
    if (tokens.includes(query)) return 2;
    if (tokens[0]?.startsWith(query)) return 3;
    return 4;
  };
  const visibilityScore = (candidate: SetterCandidate) => {
    if (activeVisible(candidate)) return 0;
    if (candidate.isActive) return 1;
    if (!candidate.excludeFromLeaderboard) return 2;
    return 3;
  };
  return (a: SetterCandidate, b: SetterCandidate) =>
    tokenScore(a) - tokenScore(b) ||
    visibilityScore(a) - visibilityScore(b) ||
    a.id.localeCompare(b.id);
}

function firstRanked(candidates: SetterCandidate[], query: string): SetterCandidate | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort(compareCandidates(query))[0];
}

/**
 * Pick the setter a free-text "Booked by" answer credits.
 *
 * 1. A known alias matches only the exact canonical name. "Cal" cannot fall
 *    through to "Calendly", and "Chris" cannot fall through to "Christian".
 *    If that person is not in the list, return null (do not auto-create).
 * 2. Otherwise an exact name match wins, including an inactive row, before
 *    any substring.
 * 3. Then a substring match among active, leaderboard-visible setters.
 * 4. Then any remaining substring match.
 */
export function pickSetterForBookedBy(
  rawName: string | null | undefined,
  candidates: SetterCandidate[],
): SetterCandidate | null {
  if (!rawName || !rawName.trim()) return null;
  const typed = normalizeBookedByName(rawName);
  if (!typed) return null;
  const setters = candidates.filter(isSetterRole);

  if (isKnownSetterAlias(rawName)) {
    const canonical = normalizeBookedByName(resolveSetterAlias(rawName) || rawName);
    const exact = setters.filter((candidate) => normalizeBookedByName(candidate.name) === canonical);
    return firstRanked(exact, canonical);
  }

  const exact = setters.filter((candidate) => normalizeBookedByName(candidate.name) === typed);
  const exactHit = firstRanked(exact, typed);
  if (exactHit) return exactHit;

  const contains = (candidate: SetterCandidate) => normalizeBookedByName(candidate.name).includes(typed);
  const visible = setters.filter((candidate) => activeVisible(candidate) && contains(candidate));
  const visibleHit = firstRanked(visible, typed);
  if (visibleHit) return visibleHit;

  return firstRanked(setters.filter(contains), typed);
}
