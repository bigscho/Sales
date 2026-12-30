// Server-side ownership check for the private Solomon link. Booking setter
// wins when it already names Solomon. Otherwise the live confirms list is
// the source of truth, so a calendar row attributed only by "Booked by"
// text can still be updated from his page.

import { prisma } from "@/lib/db";
import { getDemosPayload, resolveDayParam } from "./sidebar-data";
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
  const today = await resolveDayParam("today", now);
  const next = await resolveDayParam("next", now);
  const [todayPayload, nextPayload] = await Promise.all([
    getDemosPayload(today.ymd, today, now),
    getDemosPayload(next.ymd, next, now),
  ]);
  return [...todayPayload.items, ...nextPayload.items].some(
    (card) => card.solomonOwned && (card.itemId === item.id || card.sourceKey === item.sourceKey)
  );
}
