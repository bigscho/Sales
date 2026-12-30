// Server-side ownership check for the private Solomon link. Booking setter
// wins when it already names Solomon. Otherwise the live confirms list is
// the source of truth, so a calendar row attributed only by "Booked by"
// text can still be updated from his page.

import { prisma } from "@/lib/db";
import { getDemosPayload } from "./sidebar-data";
import { etDateString } from "./et-days";
import { resolveSolomonNextDay } from "./solomon-confirms-data";
import { isSolomonOwnedDemo, solomonExperimentEnabled } from "./solomon-experiment";

export async function coordinatorItemIsSolomonOwned(item: {
  id: string;
  bookingId: string | null;
  sourceKey: string;
}): Promise<boolean> {
  if (!solomonExperimentEnabled()) return false;
  if (item.bookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: item.bookingId },
      select: { setterId: true, setter: { select: { id: true, name: true } } },
    });
    if (
      isSolomonOwnedDemo({
        setterId: booking?.setterId ?? booking?.setter?.id ?? null,
        setterName: booking?.setter?.name ?? null,
      })
    ) {
      return true;
    }
  }
  const now = new Date();
  const today = etDateString(now);
  const next = await resolveSolomonNextDay(now);
  const [todayPayload, nextPayload] = await Promise.all([
    getDemosPayload(today, { mode: "today", skippedDays: [] }, now),
    getDemosPayload(next.ymd, { mode: "date", skippedDays: [] }, now),
  ]);
  return [...todayPayload.items, ...nextPayload.items].some(
    (card) => card.solomonOwned && (card.itemId === item.id || card.sourceKey === item.sourceKey)
  );
}
