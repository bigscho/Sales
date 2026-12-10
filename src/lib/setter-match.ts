import { prisma } from "./db";
import { matchCloserByName } from "./lead-source";
import {
  pickSetterForBookedBy,
  resolveSetterAlias,
  setterNameForAutoCreate,
  type SetterCandidate,
} from "./setter-aliases";

// Free-text "Booked by" resolution shared by the Calendly webhook, the
// Calendly poll, Google Calendar sync, and the setter-audit backfill.
// Do not match setters with an unordered `contains` findFirst — "Cal" is a
// substring of the junk setter "Calendly".

export async function loadSetterCandidates(): Promise<SetterCandidate[]> {
  const rows = await prisma.teamMember.findMany({
    where: { role: "setter" },
    select: { id: true, name: true, role: true, isActive: true, excludeFromLeaderboard: true },
  });
  return rows;
}

export async function findSetterForBookedBy(
  rawName: string | null | undefined,
  setters?: SetterCandidate[],
): Promise<SetterCandidate | null> {
  if (!rawName?.trim()) return null;
  const candidates = setters ?? (await loadSetterCandidates());
  return pickSetterForBookedBy(rawName, candidates);
}

/**
 * Closers double as setters, so a closer's name wins before the setter ranker.
 * `allowCreate` mints an excluded TeamMember only for text that is not a known
 * alias. Pass a preloaded `setters` list when resolving many rows in one pass.
 */
export async function resolveBookedByAttribution(
  rawName: string | null | undefined,
  opts?: { allowCreate?: boolean; setters?: SetterCandidate[] },
): Promise<{ setterId: string | null; closerId: string | null }> {
  const none = { setterId: null, closerId: null };
  if (!rawName?.trim()) return none;

  const closer = await matchCloserByName(resolveSetterAlias(rawName));
  if (closer) return { setterId: closer.id, closerId: closer.id };

  const setter = await findSetterForBookedBy(rawName, opts?.setters);
  if (setter) return { setterId: setter.id, closerId: null };
  if (!opts?.allowCreate) return none;

  const createName = setterNameForAutoCreate(rawName);
  if (!createName) return none;
  const created = await prisma.teamMember.create({
    data: { name: createName, role: "setter", excludeFromLeaderboard: true },
  });
  return { setterId: created.id, closerId: null };
}
