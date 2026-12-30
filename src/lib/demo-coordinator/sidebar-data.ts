// Data assembly for the sidebar routes: live demos merged with stored
// DemoCoordinatorItem state, day resolution, reschedule queue, and progress
// stats. Routes stay thin shells over these.

import { prisma } from "@/lib/db";
import { etDateString, isValidYmd, resolveNextDemoDay, shiftYmd } from "./et-days";
import { normalizeCallLog, type CallLogEntry } from "./call-log";
import { listLiveDemos, demoDaysAhead, type LiveDemoDisplay } from "./live-sync";
import { upsertConfirmItems } from "./coordinator-items";
import { bookingPhoneFilters, normalizePhone10 } from "./keys";
import {
  displayProspectName,
  dropMovedStoredRows,
  isNonDemoMeetingText,
  mergeSameDayDuplicateRows,
} from "./live-demos";
import { coordinatorConfirmStatus, isMiaConfirmed } from "./confirm-status";
import {
  isSolomonOwnedDemo,
  partitionSolomonItems,
  solomonExperimentEnabled,
} from "./solomon-experiment";

export interface SidebarDemoCard {
  itemId: string | null; // DemoCoordinatorItem id (null only in degraded pre-migration reads)
  sourceKey: string;
  bookingId: string | null;
  demoDate: string | null;
  demoDateEt: string;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  prospectTimezone: string | null;
  listingAddress: string | null;
  addressKind: string;
  closerName: string | null;
  calendarLabel: string | null;
  htmlLink: string | null;
  groupId: string | null;
  conversationId: string | null;
  inviteStatus: string | null;
  demoStatus: string | null;
  dbMismatch: boolean;
  statusMismatch: boolean;
  optedOut: boolean;
  possibleDuplicate: boolean;
  isNew: boolean;
  movedFrom: string | null;
  unread: boolean;
  callAttempts: number;
  callLog: CallLogEntry[];
  confirmStatus: string;
  notes: string | null;
  sources: string[];
  setterId: string | null;
  setterName: string | null;
  bookedBy: string | null;
  solomonOwned: boolean;
}

export interface DemosPayload {
  day: string;
  mode: "next" | "today" | "date";
  skippedDays: string[];
  items: SidebarDemoCard[];
  stats: {
    total: number;
    confirmed: number;
    needCall1: number;
    needCall2: number;
    needCall3: number;
    exhausted: number; // 3 calls, not confirmed
    cancelled: number;
  };
  liveSyncError: string | null;
  fetchedAt: string;
  solomonExperiment: boolean;
  solomonCount: number;
}

export async function resolveDayParam(
  param: string | null,
  now: Date
): Promise<{ ymd: string; mode: "next" | "today" | "date"; skippedDays: string[] }> {
  if (param === "today") return { ymd: etDateString(now), mode: "today", skippedDays: [] };
  if (isValidYmd(param)) return { ymd: param, mode: "date", skippedDays: [] };
  const days = await demoDaysAhead(now);
  const next = resolveNextDemoDay(now, (ymd) => days.has(ymd));
  return { ymd: next.targetYmd, mode: "next", skippedDays: next.skippedDays };
}

async function conversationsByGroup(groupIds: string[]): Promise<Map<string, string>> {
  if (groupIds.length === 0) return new Map();
  const rows = await prisma.missiveConversation.findMany({
    where: { groupId: { in: groupIds }, missiveConversationId: { not: null } },
    select: { groupId: true, missiveConversationId: true },
  });
  return new Map(rows.map((r) => [r.groupId, r.missiveConversationId!]));
}

type StoredItem = NonNullable<Awaited<ReturnType<typeof prisma.demoCoordinatorItem.findFirst>>>;

function toCard(
  live: LiveDemoDisplay | null,
  stored: StoredItem | null,
  conversationId: string | null,
  now: Date
): SidebarDemoCard {
  const callLog = normalizeCallLog(stored?.callLog);
  const groupLastInbound = live?.groupLastInboundAt ? new Date(live.groupLastInboundAt) : null;
  const createdAt = live?.bookingCreatedAt ? new Date(live.bookingCreatedAt) : null;
  return {
    itemId: stored?.id ?? null,
    sourceKey: live?.sourceKey ?? stored!.sourceKey,
    bookingId: live?.bookingId ?? stored?.bookingId ?? null,
    demoDate: live?.demoDate ?? stored?.demoDate?.toISOString() ?? null,
    demoDateEt: live?.demoDateEt ?? stored!.listDateEt,
    prospectName: displayProspectName(
      live?.prospectName ?? stored!.prospectName,
      live?.prospectName ?? stored!.prospectName,
      live?.prospectEmail ?? stored?.prospectEmail ?? null
    ),
    prospectEmail: live?.prospectEmail ?? stored?.prospectEmail ?? null,
    prospectPhone: live?.prospectPhone ?? stored?.prospectPhone ?? null,
    prospectTimezone: live?.prospectTimezone ?? null,
    listingAddress: live?.listingAddress ?? stored?.listingAddress ?? null,
    addressKind: live?.addressKind ?? stored?.addressKind ?? "none",
    closerName: live?.closerName ?? stored?.closerName ?? null,
    calendarLabel: live?.calendarLabel ?? stored?.calendarLabel ?? null,
    htmlLink: live?.htmlLink ?? null,
    groupId: live?.groupId ?? stored?.groupId ?? null,
    conversationId,
    inviteStatus: live?.inviteStatus ?? null,
    demoStatus: live?.demoStatus ?? null,
    dbMismatch: live?.dbMismatch ?? false,
    statusMismatch: live?.statusMismatch ?? false,
    optedOut: live?.optedOut ?? false,
    possibleDuplicate: live?.possibleDuplicate ?? false,
    isNew: !!createdAt && now.getTime() - createdAt.getTime() < 24 * 60 * 60 * 1000,
    movedFrom: live?.movedFrom ?? null,
    unread:
      !!groupLastInbound &&
      (!stored?.lastSeenInboundAt || groupLastInbound > stored.lastSeenInboundAt),
    callAttempts: callLog.length,
    callLog,
    confirmStatus: coordinatorConfirmStatus({
      storedConfirmStatus: stored?.confirmStatus ?? "pending",
      inviteStatus: live?.inviteStatus ?? null,
      demoStatus: live?.demoStatus ?? null,
    }),
    notes: stored?.notes ?? null,
    sources: live?.sources ?? stored?.sources ?? [],
    setterId: live?.setterId ?? null,
    setterName: live?.setterName ?? null,
    bookedBy: live?.bookedBy ?? null,
    solomonOwned: live?.solomonOwned ?? false,
  };
}

function computeStats(items: SidebarDemoCard[]): DemosPayload["stats"] {
  const active = items.filter(
    (i) => i.confirmStatus !== "cancelled" && i.demoStatus !== "cancelled"
  );
  const confirmed = active.filter((i) => isMiaConfirmed(i.confirmStatus));
  const unconfirmed = active.filter((i) => !isMiaConfirmed(i.confirmStatus));
  return {
    total: active.length,
    confirmed: confirmed.length,
    needCall1: unconfirmed.filter((i) => i.callAttempts === 0).length,
    needCall2: unconfirmed.filter((i) => i.callAttempts === 1).length,
    needCall3: unconfirmed.filter((i) => i.callAttempts === 2).length,
    exhausted: unconfirmed.filter((i) => i.callAttempts >= 3).length,
    cancelled: items.length - active.length,
  };
}

/**
 * Live demos for one ET day merged with coordinator state. Upserts confirm
 * items on read so a call pill never 404s right after a new booking or the
 * midnight rollover. Throws P2021 through (routes map it to migration_pending).
 */
export async function getDemosPayload(
  ymd: string,
  meta: { mode: "next" | "today" | "date"; skippedDays: string[] },
  now = new Date()
): Promise<DemosPayload> {
  const live = await listLiveDemos(ymd);
  const forDay = live.items.filter((i) => i.demoDateEt === ymd);
  await upsertConfirmItems(forDay);

  const stored = await prisma.demoCoordinatorItem.findMany({
    where: { kind: "confirm", listDateEt: ymd },
  });
  const storedByKey = new Map(stored.map((s) => [s.sourceKey, s]));
  const storedBookingIds = stored.map((s) => s.bookingId).filter((id): id is string => !!id);
  const inviteByBooking = new Map<string, string | null>();
  const setterByBooking = new Map<string, { setterId: string | null; setterName: string | null }>();
  if (storedBookingIds.length) {
    const inviteRows = await prisma.booking.findMany({
      where: { id: { in: storedBookingIds } },
      select: {
        id: true,
        inviteStatus: true,
        setterId: true,
        setter: { select: { id: true, name: true } },
      },
    });
    for (const row of inviteRows) {
      inviteByBooking.set(row.id, row.inviteStatus);
      setterByBooking.set(row.id, {
        setterId: row.setterId ?? row.setter?.id ?? null,
        setterName: row.setter?.name ?? null,
      });
    }
  }
  const groupIds = [
    ...new Set(
      [...forDay.map((i) => i.groupId), ...stored.map((s) => s.groupId)].filter(
        (g): g is string => !!g
      )
    ),
  ];
  const conversations = await conversationsByGroup(groupIds);

  const cards: SidebarDemoCard[] = [];
  const liveKeys = new Set<string>();
  for (const item of forDay) {
    if (isNonDemoMeetingText(item.prospectName)) continue;
    liveKeys.add(item.sourceKey);
    cards.push(
      toCard(
        item,
        storedByKey.get(item.sourceKey) ?? null,
        item.groupId ? (conversations.get(item.groupId) ?? null) : null,
        now
      )
    );
  }
  // Stored-only items (live source failed, or the demo vanished from the
  // calendars): keep showing the saved card so her call log never disappears.
  const storedOnly: SidebarDemoCard[] = [];
  for (const s of stored) {
    if (liveKeys.has(s.sourceKey)) continue;
    // Drop leaked internal meetings that were upserted before the filter
    // tightened (e.g. "Grassfed SDR Training — Day 1 Kickoff…").
    if (isNonDemoMeetingText(s.prospectName)) continue;
    const storedCard = toCard(
      null,
      s,
      s.groupId ? (conversations.get(s.groupId) ?? null) : null,
      now
    );
    if (!storedCard.inviteStatus && s.bookingId) {
      storedCard.inviteStatus = inviteByBooking.get(s.bookingId) ?? null;
    }
    if (s.bookingId) {
      const setter = setterByBooking.get(s.bookingId);
      storedCard.setterId = setter?.setterId ?? storedCard.setterId;
      storedCard.setterName = setter?.setterName ?? storedCard.setterName;
      storedCard.solomonOwned = isSolomonOwnedDemo({
        setterId: storedCard.setterId,
        setterName: storedCard.setterName,
        bookedBy: storedCard.bookedBy,
      });
    }
    storedOnly.push(storedCard);
  }

  let keptStored = storedOnly;
  if (!live.liveSyncError && storedOnly.length > 0) {
    const storedBookingIdsForMove = storedOnly
      .map((c) => c.bookingId)
      .filter((id): id is string => !!id);
    const movedBookings = storedBookingIdsForMove.length
      ? await prisma.booking.findMany({
          where: { id: { in: storedBookingIdsForMove } },
          select: { id: true, demoDate: true, prospectEmail: true, prospectPhone: true },
        })
      : [];
    const bookingDayById = new Map(movedBookings.map((b) => [b.id, etDateString(b.demoDate)]));
    // A booking deleted from /demos leaves its stored card behind; hide it.
    keptStored = storedOnly.filter((c) => !c.bookingId || bookingDayById.has(c.bookingId));
    const identityFilters: object[] = [];
    for (const card of storedOnly) {
      if (card.prospectEmail) {
        identityFilters.push({ prospectEmail: { equals: card.prospectEmail, mode: "insensitive" } });
      }
      const ten = normalizePhone10(card.prospectPhone);
      if (ten) identityFilters.push(...bookingPhoneFilters(ten));
    }
    const movedIdentities: Array<{
      email: string | null;
      phone: string | null;
      groupId: string | null;
      demoDateEt: string;
    }> = [];
    if (identityFilters.length > 0) {
      const others = await prisma.booking.findMany({
        where: { supersededAt: null, OR: identityFilters },
        select: { prospectEmail: true, prospectPhone: true, demoDate: true },
      });
      for (const booking of others) {
        const day = etDateString(booking.demoDate);
        // Only a later active booking means this saved card moved forward.
        if (day <= ymd) continue;
        movedIdentities.push({
          email: booking.prospectEmail,
          phone: booking.prospectPhone,
          groupId: null,
          demoDateEt: day,
        });
      }
    }
    keptStored = dropMovedStoredRows(keptStored, {
      listDateEt: ymd,
      bookingDayById,
      movedIdentities,
    });
  }
  cards.push(...keptStored);

  const deduped = mergeSameDayDuplicateRows(cards);
  cards.length = 0;
  cards.push(...deduped);

  cards.sort((a, b) => {
    const at = a.demoDate ? new Date(a.demoDate).getTime() : 0;
    const bt = b.demoDate ? new Date(b.demoDate).getTime() : 0;
    return at - bt;
  });

  const experimentOn = solomonExperimentEnabled();
  const split = partitionSolomonItems(cards);
  // Confirms / Next Demo Day stats are Mia's call list. Today still counts
  // every demo (Solomon's stay visible there, just marked).
  const statsItems = meta.mode === "today" ? cards : experimentOn ? split.mia : cards;

  return {
    day: ymd,
    mode: meta.mode,
    skippedDays: meta.skippedDays,
    items: cards,
    stats: computeStats(statsItems),
    liveSyncError: live.liveSyncError,
    fetchedAt: live.fetchedAt,
    solomonExperiment: experimentOn,
    solomonCount: experimentOn ? split.solomon.length : 0,
  };
}

export interface ReschedulePayload {
  day: string;
  open: Array<SidebarDemoCard & { rescheduleReason: string | null; surfacedAt: string | null; suggestion: { demoDate: string; bookingId: string } | null }>;
  rebooked: Array<SidebarDemoCard & { rebookedAt: string | null; rebookedFor: string | null }>;
}

/** Today's reschedule queue + auto-suggested rebookings. */
export async function getReschedulesPayload(now = new Date()): Promise<ReschedulePayload> {
  const today = etDateString(now);
  const items = await prisma.demoCoordinatorItem.findMany({
    where: { kind: "reschedule", listDateEt: today },
    orderBy: { surfacedAt: "asc" },
  });
  const groupIds = [...new Set(items.map((i) => i.groupId).filter((g): g is string => !!g))];
  const conversations = await conversationsByGroup(groupIds);

  const open: ReschedulePayload["open"] = [];
  const rebooked: ReschedulePayload["rebooked"] = [];
  for (const s of items) {
    if (isNonDemoMeetingText(s.prospectName)) continue;
    const card = toCard(null, s, s.groupId ? (conversations.get(s.groupId) ?? null) : null, now);
    card.prospectName = displayProspectName(card.prospectName, card.prospectName, card.prospectEmail);
    if (s.rebookedAt) {
      rebooked.push({
        ...card,
        rebookedAt: s.rebookedAt.toISOString(),
        rebookedFor: s.rebookedFor?.toISOString() ?? null,
      });
      continue;
    }
    // Auto-suggest: a NEW active booking for the same prospect at a later time.
    let suggestion: { demoDate: string; bookingId: string } | null = null;
    const identity: object[] = [];
    if (s.prospectEmail) {
      identity.push({ prospectEmail: { equals: s.prospectEmail, mode: "insensitive" } });
    }
    const ten = normalizePhone10(s.prospectPhone);
    if (ten) identity.push({ prospectPhone: { contains: ten } });
    if (identity.length > 0) {
      const found = await prisma.booking.findFirst({
        where: {
          OR: identity,
          supersededAt: null,
          demoDate: { gt: now },
          demo: { status: "pending" },
          ...(s.surfacedAt ? { createdAt: { gte: s.surfacedAt } } : {}),
          ...(s.bookingId ? { id: { not: s.bookingId } } : {}),
        },
        orderBy: { demoDate: "asc" },
        select: { id: true, demoDate: true },
      });
      if (found) suggestion = { demoDate: found.demoDate.toISOString(), bookingId: found.id };
    }
    open.push({
      ...card,
      rescheduleReason: s.rescheduleReason,
      surfacedAt: s.surfacedAt?.toISOString() ?? null,
      suggestion,
    });
  }
  return { day: today, open, rebooked };
}

/** Manual-add search: upcoming demos today through +7 ET days. */
export async function searchUpcomingDemos(q: string, now = new Date()) {
  const today = etDateString(now);
  const { etDayBoundsUtc } = await import("./et-days");
  const start = etDayBoundsUtc(today).startUtc;
  const end = etDayBoundsUtc(shiftYmd(today, 7)).endUtc;
  const digits = q.replace(/\D/g, "");
  const or: object[] = [
    { prospectName: { contains: q, mode: "insensitive" } },
    { prospectEmail: { contains: q, mode: "insensitive" } },
    { listingAddress: { contains: q, mode: "insensitive" } },
  ];
  if (digits.length >= 4) or.push({ prospectPhone: { contains: digits } });
  const bookings = await prisma.booking.findMany({
    where: {
      supersededAt: null,
      demoDate: { gte: start, lt: end },
      demo: { status: "pending" },
      OR: or,
    },
    include: { demo: { include: { closer: true } } },
    orderBy: { demoDate: "asc" },
    take: 20,
  });
  return bookings.map((b) => ({
    bookingId: b.id,
    sourceKey: `booking:${b.id}`,
    prospectName: b.prospectName,
    prospectEmail: b.prospectEmail,
    prospectPhone: b.prospectPhone,
    demoDate: b.demoDate.toISOString(),
    demoDateEt: etDateString(b.demoDate),
    closerName: b.demo?.closer?.name ?? null,
    listingAddress: b.listingAddress,
  }));
}
