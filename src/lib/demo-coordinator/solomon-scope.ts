// Server-side ownership check for the private Solomon link. A coordinator
// item is his only when the experiment is on and the booking setter (or, for
// a live row with no booking yet, the current Solomon confirms list) says so.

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
    return isSolomonOwnedDemo({
      setterId: booking?.setterId ?? booking?.setter?.id ?? null,
      setterName: booking?.setter?.name ?? null,
    });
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
