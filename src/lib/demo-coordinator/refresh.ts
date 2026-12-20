// 10-minute coordinator refresh (Vercel cron): re-pulls live demos for today +
// Next Demo Day, upserts confirm items, mirrors DB cancellations onto items,
// and syncs the three Missive shared labels. Missive rules do not run on custom
// channels, so this cron (plus the inline hooks) is what keeps labels truthful
// — including removing yesterday's Same-Day Reschedules label after midnight ET.

import { prisma } from "@/lib/db";
import { missiveEnabled, setConversationLabelsBatch, type LabelUpdate } from "@/lib/missive";
import { etDateString, resolveNextDemoDay } from "./et-days";
import { listLiveDemos, demoDaysAhead } from "./live-sync";
import { upsertConfirmItems } from "./coordinator-items";

export interface RefreshResult {
  today: string;
  nextDemoDay: string;
  confirmsUpserted: number;
  cancelsMirrored: number;
  labelUpdates: number;
  liveSyncError: string | null;
}

export async function refreshCoordinator(now = new Date()): Promise<RefreshResult> {
  const today = etDateString(now);
  const days = await demoDaysAhead(now);
  const next = resolveNextDemoDay(now, (ymd) => days.has(ymd));
  const nextDemoDay = next.targetYmd;

  // Live demos for both working days; upsert confirm items.
  const errors: string[] = [];
  let confirmsUpserted = 0;
  for (const ymd of new Set([today, nextDemoDay])) {
    const live = await listLiveDemos(ymd);
    if (live.liveSyncError) errors.push(`${ymd}:${live.liveSyncError}`);
    const forDay = live.items.filter((i) => i.demoDateEt === ymd);
    await upsertConfirmItems(forDay);
    confirmsUpserted += forDay.length;
  }

  // Mirror DB cancellations (Calendly cancel webhook/poll already updated Demo).
  const staleConfirms = await prisma.demoCoordinatorItem.findMany({
    where: {
      kind: "confirm",
      listDateEt: { in: [today, nextDemoDay] },
      confirmStatus: { not: "cancelled" },
      bookingId: { not: null },
    },
    select: { id: true, bookingId: true },
  });
  let cancelsMirrored = 0;
  if (staleConfirms.length > 0) {
    const cancelled = await prisma.demo.findMany({
      where: {
        bookingId: { in: staleConfirms.map((s) => s.bookingId!) },
        status: "cancelled",
      },
      select: { bookingId: true },
    });
    const cancelledIds = new Set(cancelled.map((c) => c.bookingId));
    for (const item of staleConfirms) {
      if (!cancelledIds.has(item.bookingId!)) continue;
      await prisma.demoCoordinatorItem.update({
        where: { id: item.id },
        data: { confirmStatus: "cancelled" },
      });
      cancelsMirrored++;
    }
  }

  // === Missive shared-label sync ===
  let labelUpdates = 0;
  const todayLabel = process.env.MISSIVE_LABEL_TODAYS_DEMOS_ID;
  const tomorrowLabel = process.env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID;
  const sameDayLabel = process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID;
  if (missiveEnabled() && (todayLabel || tomorrowLabel || sameDayLabel)) {
    const conversations = await prisma.missiveConversation.findMany({
      where: { missiveConversationId: { not: null } },
      select: { groupId: true, missiveConversationId: true },
    });
    if (conversations.length > 0) {
      const groupIds = conversations.map((c) => c.groupId);

      // Demo day per group: explicit booking link first, confirm item fallback.
      const groups = await prisma.sendblueGroup.findMany({
        where: { groupId: { in: groupIds } },
        select: { groupId: true, bookingId: true },
      });
      const bookingIds = groups.map((g) => g.bookingId).filter((b): b is string => !!b);
      const bookings = bookingIds.length
        ? await prisma.booking.findMany({
            where: { id: { in: bookingIds } },
            select: { id: true, demoDate: true, supersededAt: true },
          })
        : [];
      const demoDayByBooking = new Map(
        bookings.filter((b) => !b.supersededAt).map((b) => [b.id, etDateString(b.demoDate)])
      );
      const itemDays = await prisma.demoCoordinatorItem.findMany({
        where: { kind: "confirm", groupId: { in: groupIds }, listDateEt: { gte: today } },
        select: { groupId: true, listDateEt: true },
        orderBy: { listDateEt: "asc" },
      });
      const demoDayByGroup = new Map<string, string>();
      for (const g of groups) {
        const viaBooking = g.bookingId ? demoDayByBooking.get(g.bookingId) : undefined;
        if (viaBooking) demoDayByGroup.set(g.groupId, viaBooking);
      }
      for (const item of itemDays) {
        if (item.groupId && !demoDayByGroup.has(item.groupId)) {
          demoDayByGroup.set(item.groupId, item.listDateEt);
        }
      }

      // Open same-day reschedules per group.
      const openReschedules = await prisma.demoCoordinatorItem.findMany({
        where: {
          kind: "reschedule",
          listDateEt: today,
          rebookedAt: null,
          groupId: { in: groupIds },
        },
        select: { groupId: true },
      });
      const openRescheduleGroups = new Set(openReschedules.map((r) => r.groupId));

      const updates: LabelUpdate[] = [];
      for (const conv of conversations) {
        const demoDay = demoDayByGroup.get(conv.groupId) ?? null;
        const add: string[] = [];
        const remove: string[] = [];
        if (todayLabel) {
          (demoDay === today ? add : remove).push(todayLabel);
        }
        if (tomorrowLabel) {
          // Follows the NEXT DEMO DAY, not literal tomorrow — Friday labels
          // Monday's confirms so the left rail matches the sidebar.
          (demoDay === nextDemoDay && nextDemoDay !== today ? add : remove).push(tomorrowLabel);
        }
        if (sameDayLabel) {
          (openRescheduleGroups.has(conv.groupId) ? add : remove).push(sameDayLabel);
        }
        if (add.length || remove.length) {
          updates.push({
            id: conv.missiveConversationId!,
            addSharedLabels: add.length ? add : undefined,
            removeSharedLabels: remove.length ? remove : undefined,
          });
        }
      }
      const results = await setConversationLabelsBatch(updates);
      labelUpdates = results.filter((r) => r.ok).length;
      // Missive merged some conversations? Re-point our mapping at the survivor.
      for (const r of results) {
        if (r.ok && r.resultId && r.resultId !== r.requestedId) {
          await prisma.missiveConversation.updateMany({
            where: { missiveConversationId: r.requestedId },
            data: { missiveConversationId: r.resultId },
          });
        }
      }
    }
  }

  await prisma.syncLog.create({
    data: {
      source: "missive",
      syncType: "sidebar_refresh",
      status: errors.length ? "partial" : "success",
      recordsSynced: confirmsUpserted,
      errorMessage: errors.length ? errors.join("; ").slice(0, 500) : null,
      completedAt: new Date(),
    },
  });

  return {
    today,
    nextDemoDay,
    confirmsUpserted,
    cancelsMirrored,
    labelUpdates,
    liveSyncError: errors.length ? errors.join("; ") : null,
  };
}
