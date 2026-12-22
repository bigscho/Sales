// Match a SendBlue group to a booking when bookingId is null and
// prospectPhone holds a Grassfed team number. Pure helpers — production
// wrappers in bridge-prod / open-chat-prod supply the DB rows.

import { normalizePhone10 } from "./keys";
import { pickLeadName } from "./thread-title";
import {
  formatUnknownTextThread,
  prospectPhonesFromGroup,
  type TeamPhoneDirectory,
  teamPhoneDirectory,
} from "./team-phones";
import { preferProspectDisplayName } from "./prospect-name";

export interface GroupBookingLite {
  id: string;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  demoDate: Date;
}

export function bookingMatchesGroupPhones(
  bookingPhone: string | null | undefined,
  groupPhones: string[]
): boolean {
  const ten = normalizePhone10(bookingPhone);
  return !!ten && groupPhones.includes(ten);
}

export function pickBookingForGroupPhones(
  bookings: GroupBookingLite[],
  groupPhones: string[]
): GroupBookingLite | null {
  if (groupPhones.length === 0) return null;
  const matches = bookings.filter((b) => bookingMatchesGroupPhones(b.prospectPhone, groupPhones));
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.demoDate.getTime() - a.demoDate.getTime());
  return matches[0];
}

export function groupLookupPhones(
  group: { prospectPhone?: string | null; participants?: string | null },
  directory: TeamPhoneDirectory = teamPhoneDirectory()
): string[] {
  return prospectPhonesFromGroup(group, directory);
}

export function resolveTextThreadProspectName(input: {
  bookingName?: string | null;
  itemName?: string | null;
  participantName?: string | null;
  prospectPhone?: string | null;
  fallbackPhone?: string | null;
}): string {
  const named = pickLeadName(
    preferProspectDisplayName(input.bookingName, input.itemName, input.participantName),
    input.bookingName,
    input.itemName,
    input.participantName
  );
  if (named && named !== "Unknown") return named;
  return formatUnknownTextThread(input.prospectPhone || input.fallbackPhone);
}
