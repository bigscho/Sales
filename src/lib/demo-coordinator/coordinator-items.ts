// DemoCoordinatorItem persistence: upserts keyed by (kind, sourceKey,
// listDateEt), canonical-key migration (calendly:/gcal:/sendblue: rows merge
// into booking:<id> once a live Booking matches, so call logs and notes never
// split), and the pure trigger decisions the webhooks rely on.

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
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

/**
 * Migrate an item stored under a non-booking key to booking:<id>, merging into
 * an existing booking-keyed row (call log with more attempts wins; notes concat;
 * sources union) so state never splits across keys. Runs in one transaction.
 */
export async function migrateSourceKeyToBooking(
  kind: string,
  listDateEt: string,
  fromKeys: string[],
  bookingId: string
): Promise<void> {
  const toKey = `booking:${bookingId}`;
  const candidates = fromKeys.filter((k) => k && k !== toKey);
  if (candidates.length === 0) return;
  await prisma.$transaction(async (tx) => {
    const fromRows = await tx.demoCoordinatorItem.findMany({
      where: { kind, listDateEt, sourceKey: { in: candidates } },
    });
    if (fromRows.length === 0) return;
    const target = await tx.demoCoordinatorItem.findUnique({
      where: { kind_sourceKey_listDateEt: { kind, sourceKey: toKey, listDateEt } },
    });
    if (!target) {
      // Simple rename of the richest row; extra rows merge into it below.
      const [first, ...rest] = fromRows;
      await tx.demoCoordinatorItem.update({
        where: { id: first.id },
        data: { sourceKey: toKey, bookingId },
      });
      for (const row of rest) {
        await tx.demoCoordinatorItem.delete({ where: { id: row.id } });
      }
      return;
    }
    for (const row of fromRows) {
      const keepRowLog = row.callAttempts > target.callAttempts;
      await tx.demoCoordinatorItem.update({
        where: { id: target.id },
        data: {
          bookingId,
          ...(keepRowLog
            ? { callLog: row.callLog ?? Prisma.JsonNull, callAttempts: row.callAttempts }
            : {}),
          notes: [target.notes, row.notes].filter(Boolean).join("\n") || null,
          sources: Array.from(new Set([...(target.sources || []), ...(row.sources || [])])),
          confirmStatus: target.confirmStatus === "pending" ? row.confirmStatus : target.confirmStatus,
          surfacedAt: target.surfacedAt ?? row.surfacedAt,
          lastSeenInboundAt:
            (row.lastSeenInboundAt?.getTime() ?? 0) > (target.lastSeenInboundAt?.getTime() ?? 0)
              ? row.lastSeenInboundAt
              : target.lastSeenInboundAt,
          rebookedAt: target.rebookedAt ?? row.rebookedAt,
          rebookedFor: target.rebookedFor ?? row.rebookedFor,
        },
      });
      await tx.demoCoordinatorItem.delete({ where: { id: row.id } });
    }
  });
}

// === Confirm items (auto-upsert on read) ===

/**
 * Upsert confirm items for the live demos of one ET day. Display fields refresh
 * every read; coordinator state (callLog, notes, confirmStatus, rebooked*) is
 * never touched on update. listDateEt is always the DEMO's ET date, never the
 * day she called — Friday calls on Monday demos survive the weekend.
 */
export async function upsertConfirmItems(items: LiveDemoDisplay[]): Promise<void> {
  for (const item of items) {
    const listDateEt = item.demoDateEt;
    if (item.bookingId) {
      const altKeys = [
        item.calendlyEventUuid ? `calendly:${item.calendlyEventUuid}` : null,
        item.gcalEventId ? `gcal:${item.gcalEventId}` : null,
        item.groupId ? `sendblue:${item.groupId}` : null,
      ].filter((k): k is string => !!k);
      await migrateSourceKeyToBooking("confirm", listDateEt, altKeys, item.bookingId);
    }
    const display = {
      verifiedDemoAt: item.verifiedDemo ? new Date() : null,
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
        sources: withSource(existing.sources, input.source),
        lastSeenInboundAt: input.addedBy === "sendblue_inbound" ? now : existing.lastSeenInboundAt,
        rescheduleReason: existing.rescheduleReason ?? input.rescheduleReason,
        groupId: existing.groupId ?? input.groupId ?? null,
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
  const ten = String(opts.phone ?? "").replace(/\D/g, "").slice(-10);
  if (ten.length === 10) identity.push({ prospectPhone: { contains: ten } });
  if (identity.length === 0) return false;
  const hit = await prisma.booking.findFirst({
    where: {
      OR: identity,
      supersededAt: null,
      demoDate: { gte: now, lte: horizon },
      demo: { status: "pending" },
      ...(opts.excludeCalendarEventId
        ? { calendarEventId: { not: opts.excludeCalendarEventId } }
        : {}),
    },
    select: { id: true },
  });
  return !!hit;
}
