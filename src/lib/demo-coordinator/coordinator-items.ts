// DemoCoordinatorItem persistence: upserts keyed by (kind, sourceKey,
// listDateEt), canonical-key migration (calendly:/gcal:/sendblue: rows merge
// into booking:<id> once a live Booking matches, so call logs and notes never
// split), and the pure trigger decisions the webhooks rely on.

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { bookingPhoneFilters, normalizePhone10 } from "./keys";
import { normalizeCallLog } from "./call-log";
import { etDateString } from "./et-days";
import type { LiveDemoDisplay } from "./live-sync";

/** Prisma "table does not exist" — migration not applied yet. Callers degrade. */
export function isMissingTableError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2021"
  );
}

// === Pure decisions ===

/**
 * Calendly invitee.canceled → same-day reschedule queue ONLY for a true cancel:
 * not a reschedule-cancel (the paired created event keeps the meeting alive),
 * and not when the prospect already has another active demo coming up.
 */
export function shouldQueueCalendlyCancel(input: {
  rescheduled: boolean;
  hasOtherActiveDemoSoon: boolean;
}): boolean {
  return !input.rescheduled && !input.hasOtherActiveDemoSoon;
}

/** Append-if-missing for the sources chip list. */
export function withSource(sources: string[] | undefined | null, source: string): string[] {
  const list = Array.isArray(sources) ? [...sources] : [];
  if (!list.includes(source)) list.push(source);
  return list;
}

// === Key migration ===

// A provider-only item can gain its Booking after the email or text arrives.
// Move the roster (demo day), work queue (receipt day), and conversation
// references together. Repeated syncs should perform no writes to old work.
async function mergeCoordinatorRows(tx: Prisma.TransactionClient, kind: string, listDateEt: string,
  fromKeys: string[], bookingId: string) {
  const toKey = "booking:" + bookingId;
  const rows = await tx.demoCoordinatorItem.findMany({
    where: { kind, listDateEt, sourceKey: { in: [...fromKeys, toKey] } },
    orderBy: [{ callAttempts: "desc" }, { createdAt: "asc" }],
  });
  const target = rows.find(r => r.sourceKey === toKey) ?? rows[0];
  if (!target || (target.sourceKey === toKey && rows.length === 1)) return;
  const latest = (key: "rebookedAt" | "lastSeenInboundAt") =>
    rows.filter(r => r[key]).sort((a, b) => Number(b[key]) - Number(a[key]))[0];
  const rebook = latest("rebookedAt");
  // A booking and its mirror can each have calls recorded before sync.
  // Combine distinct attempts in time order using the same three-call cap.
  const calls = rows.flatMap(row => normalizeCallLog(row.callLog));
  const log = normalizeCallLog([...new Map(calls.map(c => [c.at, c])).values()]
    .sort((a, b) => a.at.localeCompare(b.at)));
  const groupId = target.groupId ?? rows.find(r => r.groupId)?.groupId;
  await tx.demoCoordinatorItem.update({
    where: { id: target.id },
    data: {
      sourceKey: toKey, bookingId, groupId,
      callLog: log.map(entry => ({ ...entry })),
      callAttempts: log.length,
      notes: Array.from(new Set(rows.map(r => r.notes).filter(Boolean))).join("\n") || null,
      sources: Array.from(new Set(rows.flatMap(r => r.sources))),
      confirmStatus: target.confirmStatus === "pending"
        ? rows.find(r => r.confirmStatus !== "pending")?.confirmStatus ?? "pending"
        : target.confirmStatus,
      rescheduleReason: target.rescheduleReason ?? rows.find(r => r.rescheduleReason)?.rescheduleReason,
      surfacedAt: target.surfacedAt ?? rows.find(r => r.surfacedAt)?.surfacedAt,
      lastSeenInboundAt: latest("lastSeenInboundAt")?.lastSeenInboundAt,
      rebookedAt: rebook?.rebookedAt, rebookedFor: rebook?.rebookedFor,
    },
  });
  const merged = rows.filter(r => r.id !== target.id);
  if (merged.length) await tx.demoCoordinatorItem.deleteMany({ where: { id: { in: merged.map(r => r.id) } } });
}

function sourceAliases(item: LiveDemoDisplay) {
  return [
    item.calendlyEventUuid ? "calendly:" + item.calendlyEventUuid : null,
    item.gcalEventId ? "gcal:" + item.gcalEventId : null,
    item.groupId ? "sendblue:" + item.groupId : null,
  ].filter((k): k is string => !!k);
}

async function linkBookingAliases(items: LiveDemoDisplay[]) {
  const today = etDateString(new Date());
  const booked = items.filter(i => i.bookingId);
  const aliases = booked.flatMap(sourceAliases);
  if (!aliases.length) return;
  // One preflight per roster, rather than opening a transaction for every
  // booking on every sidebar read. Leave ambiguous shared aliases unlinked.
  const [cards, mail, texts] = await Promise.all([
    prisma.demoCoordinatorItem.findMany({
      where: { sourceKey: { in: aliases }, listDateEt: { in: [today, ...booked.map(i => i.demoDateEt)] } },
      select: { sourceKey: true },
    }),
    prisma.missiveDemoEmail.findMany({ where: { demoKey: { in: aliases } }, select: { demoKey: true } }),
    prisma.missiveConversation.findMany({ where: { demoKey: { in: aliases } }, select: { demoKey: true } }),
  ]);
  const existing = new Set([...cards.map(c => c.sourceKey), ...mail.map(m => m.demoKey), ...texts.map(t => t.demoKey)]);
  for (const item of booked) {
    const keys = sourceAliases(item).filter(k => existing.has(k) && aliases.indexOf(k) === aliases.lastIndexOf(k));
    if (!keys.length) continue;
    const bookingId = item.bookingId!;
    const data = { demoKey: "booking:" + bookingId };
    await prisma.$transaction(async tx => {
      await mergeCoordinatorRows(tx, "confirm", item.demoDateEt, keys, bookingId);
      await mergeCoordinatorRows(tx, "reschedule", today, keys, bookingId);
      await tx.missiveDemoEmail.updateMany({ where: { demoKey: { in: keys } }, data });
      await tx.missiveConversation.updateMany({ where: { demoKey: { in: keys } }, data });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}

// === Confirm items (auto-upsert on read) ===

/**
 * Upsert confirm items for the live demos of one ET day. Display fields refresh
 * every read; coordinator state (callLog, notes, confirmStatus, rebooked*) is
 * never touched on update. listDateEt is always the DEMO's ET date, never the
 * day she called — Friday calls on Monday demos survive the weekend.
 */
export async function upsertConfirmItems(items: LiveDemoDisplay[]): Promise<void> {
  await linkBookingAliases(items);
  for (const item of items) {
    const listDateEt = item.demoDateEt;
    const display = {
      verifiedDemoAt: item.verifiedDemoAt ? new Date(item.verifiedDemoAt) : null,
      bookingId: item.bookingId,
      demoDate: new Date(item.demoDate),
      prospectName: item.prospectName,
      prospectEmail: item.prospectEmail,
      prospectPhone: item.prospectPhone,
      listingAddress: item.listingAddress,
      addressKind: item.addressKind,
      closerName: item.closerName,
      calendarLabel: item.calendarLabel,
      groupId: item.groupId,
    };
    try {
      await prisma.demoCoordinatorItem.upsert({
        where: {
          kind_sourceKey_listDateEt: { kind: "confirm", sourceKey: item.sourceKey, listDateEt },
        },
        create: {
          kind: "confirm",
          sourceKey: item.sourceKey,
          listDateEt,
          addedBy: "sync",
          ...display,
        },
        update: display,
      });
    } catch (err) {
      // Two concurrent reads can race the same create; the loser's P2002 just
      // means the row exists — refresh its display fields and move on.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        await prisma.demoCoordinatorItem.updateMany({
          where: { kind: "confirm", sourceKey: item.sourceKey, listDateEt },
          data: display,
        });
      } else {
        throw err;
      }
    }
  }
}

/**
 * Create confirm rows that do not exist yet. An existing row is left exactly
 * as it is, including groupId, calendarLabel, and verifiedDemoAt.
 */
export async function createMissingConfirmItems(items: LiveDemoDisplay[]): Promise<void> {
  for (const item of items) {
    const listDateEt = item.demoDateEt;
    const existing = await prisma.demoCoordinatorItem.findUnique({
      where: {
        kind_sourceKey_listDateEt: { kind: "confirm", sourceKey: item.sourceKey, listDateEt },
      },
      select: { id: true },
    });
    if (existing) continue;
    try {
      await prisma.demoCoordinatorItem.create({
        data: {
          kind: "confirm",
          sourceKey: item.sourceKey,
          listDateEt,
          addedBy: "sync",
          bookingId: item.bookingId,
          demoDate: new Date(item.demoDate),
          prospectName: item.prospectName,
          prospectEmail: item.prospectEmail,
          prospectPhone: item.prospectPhone,
          listingAddress: item.listingAddress,
          addressKind: item.addressKind,
          closerName: item.closerName,
          calendarLabel: item.calendarLabel,
          groupId: item.groupId,
        },
      });
    } catch (err) {
      // A concurrent create won the race. Leave that row untouched.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
      throw err;
    }
  }
}

// === Reschedule items ===

export interface RescheduleUpsertInput {
  sourceKey: string;
  bookingId?: string | null;
  demoDate?: Date | null;
  prospectName: string;
  prospectEmail?: string | null;
  prospectPhone?: string | null;
  listingAddress?: string | null;
  addressKind?: string;
  closerName?: string | null;
  calendarLabel?: string | null;
  groupId?: string | null;
  rescheduleReason: string; // keyword | calendly_cancel | no_show | email | manual | cancelled
  source: string; // text | calendly | email | no_show | manual
  addedBy: string; // sidebar | sendblue_inbound | calendly_webhook | sync
  now?: Date;
  inboundAt?: Date; // Original provider time, never a retry timestamp.
}

/**
 * Create or refresh TODAY's reschedule item for a prospect. Re-triggering the
 * same item appends the source chip and bumps surfacedAt only when unset;
 * coordinator state survives. Returns the row (today-ET keyed, so yesterday's
 * queue clears itself at midnight with no deletion).
 */
export async function upsertRescheduleItem(input: RescheduleUpsertInput) {
  const now = input.now ?? new Date();
  const listDateEt = etDateString(now);
  const existing = await prisma.demoCoordinatorItem.findUnique({
    where: {
      kind_sourceKey_listDateEt: { kind: "reschedule", sourceKey: input.sourceKey, listDateEt },
    },
  });
  if (existing) {
    return prisma.demoCoordinatorItem.update({
      where: { id: existing.id },
      data: {
        // A new request after Mia rebooked is fresh work. A delayed
        // delivery or a retry of the earlier one cannot reopen it.
        ...(existing.rebookedAt && input.inboundAt && input.inboundAt > existing.rebookedAt
          ? { rebookedAt: null, rebookedFor: null, groupId: input.groupId ?? existing.groupId, surfacedAt: now }
          : { groupId: existing.groupId ?? input.groupId ?? null }),
        sources: withSource(existing.sources, input.source),
        lastSeenInboundAt: input.addedBy === "sendblue_inbound" ? now : existing.lastSeenInboundAt,
        rescheduleReason: existing.rescheduleReason ?? input.rescheduleReason,
        bookingId: existing.bookingId ?? input.bookingId ?? null,
      },
    });
  }
  try {
    return await createRescheduleRow(input, listDateEt, now);
  } catch (err) {
    // Concurrent trigger (text + Calendly cancel in the same second) — the
    // unique key makes one the winner; the loser appends its source chip.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const row = await prisma.demoCoordinatorItem.findUnique({
        where: {
          kind_sourceKey_listDateEt: { kind: "reschedule", sourceKey: input.sourceKey, listDateEt },
        },
      });
      if (row) {
        return prisma.demoCoordinatorItem.update({
          where: { id: row.id },
          data: { sources: withSource(row.sources, input.source) },
        });
      }
    }
    throw err;
  }
}

function createRescheduleRow(input: RescheduleUpsertInput, listDateEt: string, now: Date) {
  return prisma.demoCoordinatorItem.create({
    data: {
      kind: "reschedule",
      sourceKey: input.sourceKey,
      listDateEt,
      bookingId: input.bookingId ?? null,
      demoDate: input.demoDate ?? null,
      prospectName: input.prospectName,
      prospectEmail: input.prospectEmail ?? null,
      prospectPhone: input.prospectPhone ?? null,
      listingAddress: input.listingAddress ?? null,
      addressKind: input.addressKind ?? "none",
      closerName: input.closerName ?? null,
      calendarLabel: input.calendarLabel ?? null,
      groupId: input.groupId ?? null,
      rescheduleReason: input.rescheduleReason,
      sources: [input.source],
      surfacedAt: now,
      lastSeenInboundAt: input.addedBy === "sendblue_inbound" ? now : null,
      addedBy: input.addedBy,
    },
  });
}

/** Does this prospect have another active demo in the next `days` days? */
export async function hasOtherActiveDemoSoon(opts: {
  email?: string | null;
  phone?: string | null;
  excludeCalendarEventId?: string | null;
  now?: Date;
  days?: number;
}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const horizon = new Date(now.getTime() + (opts.days ?? 14) * 24 * 60 * 60 * 1000);
  const identity: object[] = [];
  if (opts.email) identity.push({ prospectEmail: { equals: opts.email, mode: "insensitive" } });
  const ten = normalizePhone10(opts.phone);
  if (ten) identity.push(...bookingPhoneFilters(ten));
  if (identity.length === 0) return false;
  const hit = await prisma.booking.findFirst({
    where: {
      OR: identity,
      supersededAt: null,
      demoDate: { gte: now, lte: horizon },
      demo: { status: "pending" },
      ...(opts.excludeCalendarEventId
        ? { AND: [{ OR: [{ calendarEventId: null }, { calendarEventId: { not: opts.excludeCalendarEventId } }] }] }
        : {}),
    },
    select: { id: true },
  });
  return !!hit;
}
