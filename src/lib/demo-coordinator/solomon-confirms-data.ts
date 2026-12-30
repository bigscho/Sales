// Solomon's private confirms list. Today, plus the next ET day that has one of
// his pending demos. That day is independent of Mia's next demo day, which
// skips days only he booked. The DB fallback reads existing coordinator rows
// and creates a row only when one is missing, so a poll cannot wipe groupId,
// calendarLabel, or verifiedDemoAt.

import { prisma } from "@/lib/db";
import { canonicalSourceKey } from "./keys";
import { normalizeCallLog } from "./call-log";
import { etDateString, etDayBoundsUtc, resolveNextDemoDay } from "./et-days";
import { createMissingConfirmItems } from "./coordinator-items";
import { getDemosPayload } from "./sidebar-data";
import type { SidebarDemoCard } from "./sidebar-data";
import type { LiveDemoDisplay } from "./live-sync";
import { solomonDemoDaysAhead } from "./live-sync";
import { keepDbOnlyDemo, groupFor, type GroupRowLite } from "./live-demos";
import { isSolomonOwnedDemo, partitionSolomonItems } from "./solomon-experiment";
import { coordinatorConfirmStatus } from "./confirm-status";
import { loadOptOutIndex, matchesOptOut } from "@/lib/confirmations/opt-out";
import { solomonFallbackBookingVisible } from "./solomon-list";

const LIVE_WAIT_MS = 12_000;

export interface SolomonDayPayload {
  day: string;
  items: SidebarDemoCard[];
  liveSyncError: string | null;
  fetchedAt: string;
}

export interface SolomonConfirmsPayload {
  today: SolomonDayPayload;
  next: SolomonDayPayload;
  fetchedAt: string;
}

export async function resolveSolomonNextDay(now: Date): Promise<{ ymd: string; skippedDays: string[] }> {
  const days = await solomonDemoDaysAhead(now);
  const next = resolveNextDemoDay(now, (ymd) => days.has(ymd));
  return { ymd: next.targetYmd, skippedDays: next.skippedDays };
}

function closerName(name: string | null | undefined): "Colin" | "Matthew" | null {
  if (!name) return null;
  if (name.includes("Colin")) return "Colin";
  if (name.includes("Matthew")) return "Matthew";
  return null;
}

async function solomonBookingsForDay(ymd: string) {
  const { startUtc, endUtc } = etDayBoundsUtc(ymd);
  const rows = await prisma.booking.findMany({
    where: {
      demoDate: { gte: startUtc, lt: endUtc },
      supersededAt: null,
    },
    select: {
      id: true,
      prospectName: true,
      prospectEmail: true,
      prospectPhone: true,
      prospectTimezone: true,
      listingAddress: true,
      demoDate: true,
      inviteStatus: true,
      createdAt: true,
      setterId: true,
      setter: { select: { id: true, name: true } },
      demo: { select: { status: true, closer: { select: { name: true } } } },
    },
  });
  return rows.filter((row) =>
    isSolomonOwnedDemo({
      setterId: row.setterId ?? row.setter?.id ?? null,
      setterName: row.setter?.name ?? null,
    })
  );
}

function bookingToLive(
  row: Awaited<ReturnType<typeof solomonBookingsForDay>>[number],
  ymd: string,
  group: GroupRowLite | null
): LiveDemoDisplay {
  return {
    sourceKey: canonicalSourceKey({ bookingId: row.id }),
    bookingId: row.id,
    calendlyEventUuid: null,
    gcalEventId: null,
    demoDate: row.demoDate.toISOString(),
    demoDateEt: ymd,
    prospectName: row.prospectName,
    prospectEmail: row.prospectEmail,
    prospectPhone: row.prospectPhone,
    prospectTimezone: row.prospectTimezone,
    listingAddress: row.listingAddress,
    addressKind: row.listingAddress ? "listing" : "none",
    setterId: row.setterId ?? row.setter?.id ?? null,
    setterName: row.setter?.name ?? null,
    bookedBy: null,
    solomonOwned: true,
    closerName: closerName(row.demo?.closer?.name ?? null),
    calendarLabel: null,
    htmlLink: null,
    groupId: group?.groupId ?? null,
    groupLastInboundAt: group?.lastInboundAt?.toISOString() ?? null,
    inviteStatus: row.inviteStatus,
    demoStatus: row.demo?.status ?? null,
    dbMismatch: false,
    statusMismatch: false,
    optedOut: false,
    possibleDuplicate: false,
    bookingCreatedAt: row.createdAt.toISOString(),
    movedFrom: null,
    sources: ["db"],
  };
}

async function loadSolomonDayFromDb(ymd: string, now: Date): Promise<SolomonDayPayload> {
  const bookings = await solomonBookingsForDay(ymd);
  const stored = await prisma.demoCoordinatorItem.findMany({
    where: { kind: "confirm", listDateEt: ymd },
  });
  const storedByBooking = new Map(
    stored.filter((row) => row.bookingId).map((row) => [row.bookingId!, row])
  );
  const visible = bookings.filter((row) =>
    solomonFallbackBookingVisible({
      prospectName: row.prospectName,
      prospectEmail: row.prospectEmail,
      prospectPhone: row.prospectPhone,
      demoStatus: row.demo?.status ?? null,
      hasStoredItem: storedByBooking.has(row.id),
      keepDemo: keepDbOnlyDemo({
        prospectName: row.prospectName,
        prospectEmail: row.prospectEmail,
        prospectPhone: row.prospectPhone,
      }),
    })
  );

  const groups: GroupRowLite[] = await prisma.sendblueGroup.findMany({
    where: { internal: false },
    select: {
      groupId: true,
      bookingId: true,
      prospectPhone: true,
      participants: true,
      lastInboundAt: true,
    },
  });
  const groupByBooking = new Map(
    visible.map((row) => [row.id, groupFor(groups, [row.id], row.prospectPhone)])
  );

  const missing = visible.filter(
    (row) => row.demo?.status === "pending" && !storedByBooking.has(row.id)
  );
  if (missing.length) {
    await createMissingConfirmItems(
      missing.map((row) => bookingToLive(row, ymd, groupByBooking.get(row.id) ?? null))
    );
  }

  const freshStored = missing.length
    ? await prisma.demoCoordinatorItem.findMany({
        where: { kind: "confirm", listDateEt: ymd },
      })
    : stored;
  const freshByBooking = new Map(
    freshStored.filter((row) => row.bookingId).map((row) => [row.bookingId!, row])
  );
  const optOuts = await loadOptOutIndex();
  const items: SidebarDemoCard[] = [];
  for (const booking of visible) {
    const row = freshByBooking.get(booking.id);
    if (!row) continue;
    const group = groupByBooking.get(booking.id) ?? null;
    const groupId = row.groupId ?? group?.groupId ?? null;
    const callLog = normalizeCallLog(row.callLog);
    items.push({
      itemId: row.id,
      sourceKey: row.sourceKey,
      bookingId: booking.id,
      demoDate: booking.demoDate.toISOString(),
      demoDateEt: ymd,
      prospectName: booking.prospectName,
      prospectEmail: booking.prospectEmail,
      prospectPhone: booking.prospectPhone,
      prospectTimezone: booking.prospectTimezone,
      listingAddress: booking.listingAddress ?? row.listingAddress,
      addressKind: booking.listingAddress ? "listing" : row.addressKind,
      closerName: closerName(booking.demo?.closer?.name ?? null) ?? row.closerName,
      calendarLabel: row.calendarLabel,
      htmlLink: null,
      groupId,
      conversationId: null,
      inviteStatus: booking.inviteStatus,
      demoStatus: booking.demo?.status ?? null,
      dbMismatch: false,
      statusMismatch: false,
      optedOut: matchesOptOut(optOuts, booking.prospectPhone, groupId),
      possibleDuplicate: false,
      isNew: now.getTime() - booking.createdAt.getTime() < 24 * 60 * 60 * 1000,
      movedFrom: null,
      unread: false,
      callAttempts: callLog.length,
      callLog,
      confirmStatus: coordinatorConfirmStatus({
        storedConfirmStatus: row.confirmStatus,
        inviteStatus: booking.inviteStatus,
        demoStatus: booking.demo?.status ?? null,
      }),
      notes: row.notes,
      sources: row.sources,
      setterId: booking.setterId ?? booking.setter?.id ?? null,
      setterName: booking.setter?.name ?? null,
      bookedBy: null,
      solomonOwned: true,
    });
  }
  items.sort((a, b) => {
    const at = a.demoDate ? new Date(a.demoDate).getTime() : 0;
    const bt = b.demoDate ? new Date(b.demoDate).getTime() : 0;
    return at - bt;
  });
  return {
    day: ymd,
    items,
    liveSyncError: null,
    fetchedAt: now.toISOString(),
  };
}

async function loadSolomonDayLive(ymd: string, mode: "today" | "date", now: Date): Promise<SolomonDayPayload> {
  const payload = await getDemosPayload(ymd, { mode, skippedDays: [] }, now);
  return {
    day: payload.day,
    items: partitionSolomonItems(payload.items).solomon,
    liveSyncError: payload.liveSyncError,
    fetchedAt: payload.fetchedAt,
  };
}

async function loadSolomonDay(ymd: string, mode: "today" | "date", now: Date): Promise<SolomonDayPayload> {
  const db = await loadSolomonDayFromDb(ymd, now);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const live = await Promise.race([
      loadSolomonDayLive(ymd, mode, now),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LIVE_WAIT_MS);
      }),
    ]);
    // A successful live read is the same list Mia's sidebar uses. If that
    // read is slow, empty, or failed, keep the coordinator rows already saved.
    if (live && !live.liveSyncError && (live.items.length > 0 || db.items.length === 0)) {
      return live;
    }
    return {
      ...db,
      liveSyncError: live?.liveSyncError ?? (live ? db.liveSyncError : "live_sync_slow"),
      fetchedAt: live?.fetchedAt ?? db.fetchedAt,
    };
  } catch (err) {
    console.error("solomon live confirms failed:", err instanceof Error ? err.message : "error");
    return { ...db, liveSyncError: "live_sync_failed" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Today and Solomon's next demo day, not Mia's next demo day. */
export async function getSolomonConfirmsPayload(now = new Date()): Promise<SolomonConfirmsPayload> {
  const today = etDateString(now);
  const next = await resolveSolomonNextDay(now);
  const [todayPayload, nextPayload] = await Promise.all([
    loadSolomonDay(today, "today", now),
    loadSolomonDay(next.ymd, "date", now),
  ]);
  return {
    today: todayPayload,
    next: nextPayload,
    fetchedAt: new Date().toISOString(),
  };
}
