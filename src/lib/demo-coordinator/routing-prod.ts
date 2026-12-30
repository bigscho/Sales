import { etDateString } from "./et-days";
import { prisma } from "@/lib/db";
import { HOUR, type ScheduledDemo } from "./routing";
import { isNonDemoMeetingText } from "./live-demos";

// Booking+Demo is created by the Calendly and GCal sales-event ingestion
// filters. Only a fresh live sync may vouch for an event missing that pair.
export async function scheduledDemos(now: Date, beforeMigration = false): Promise<ScheduledDemo[]> {
  const demoDate = { gte: new Date(+now - 14 * 24 * HOUR), lte: new Date(+now + 45 * 24 * HOUR) };
  const identity = { prospectName: true, prospectEmail: true, prospectPhone: true } as const;
  const [bookings, items, requests] = await Promise.all([
    prisma.booking.findMany({
      where: { supersededAt: null, demoDate, demo: { isNot: null } },
      select: { ...identity, id: true, calendarEventId: true, demoDate: true, inviteAcceptedAt: true, demo: { select: { status: true, closer: { select: { name: true } } } } },
    }),
    beforeMigration ? [] : prisma.demoCoordinatorItem.findMany({
      where: { kind: "confirm", demoDate, verifiedDemoAt: { gte: new Date(+now - HOUR) } },
      orderBy: { verifiedDemoAt: "asc" }, // Latest sync wins when a slot changed days.
      select: { ...identity, bookingId: true, sourceKey: true, demoDate: true, groupId: true, closerName: true, confirmStatus: true },
    }),
    prisma.demoCoordinatorItem.findMany({
      where: { kind: "reschedule", rebookedAt: null, listDateEt: etDateString(now) },
      select: { sourceKey: true, groupId: true },
    }),
  ]);
  const open = new Set(requests.map(r => r.sourceKey));
  const openGroups = new Set(requests.filter(r => r.groupId).map(r => r.groupId));
  const live = new Map(items.map(i => [i.sourceKey, i]));
  const demos: ScheduledDemo[] = [];
  for (const b of bookings) {
    const key = "booking:" + b.id;
    const item = live.get(key);
    demos.push({
      key, calendarEventId: b.calendarEventId, demoDate: item?.demoDate ?? b.demoDate, status: b.demo!.status,
      closerName: b.demo?.closer?.name ?? item?.closerName,
      name: b.prospectName, email: b.prospectEmail || item?.prospectEmail || null,
      phone: b.prospectPhone || item?.prospectPhone || null, groupId: item?.groupId,
      openRequest: open.has(key) || (!!item && openGroups.has(item.groupId)), inviteAcceptedAt: b.inviteAcceptedAt,
    });
  }
  for (const i of live.values()) {
    if (i.bookingId || !i.demoDate || !/^(calendly|gcal):/.test(i.sourceKey)) continue;
    demos.push({
      key: i.sourceKey, demoDate: i.demoDate, status: i.confirmStatus === "cancelled" ? "cancelled" : "pending",
      closerName: i.closerName,
      name: i.prospectName, email: i.prospectEmail, phone: i.prospectPhone, groupId: i.groupId,
      openRequest: open.has(i.sourceKey),
    });
  }
  return demos.filter(d => !isNonDemoMeetingText(d.name) && !/\b(?:intro|reconnect)\b/i.test(d.name));
}
