// 10-minute coordinator refresh (Vercel cron): re-pulls live demos for today +
// Next Demo Day, upserts confirm items, mirrors DB cancellations onto items,
// and syncs the three Missive shared labels. Missive rules do not run on custom
// channels, so this cron (plus the inline hooks) is what keeps labels truthful
// — including removing yesterday's Same-Day Reschedules label after midnight ET.

import { activeDemo } from "./routing";
import { scheduledDemos } from "./routing-prod";
import { isDemoClient } from "./email-filter";
import { prodEmailFilterLookups } from "./email-filter-prod";
import { reconcileDemoEmails } from "./email-lifecycle-prod";
import { prisma } from "@/lib/db";
import {
  discoverConversationsForGroups,
  missiveEnabled,
  setConversationLabelsBatch,
  type LabelUpdate,
} from "@/lib/missive";
import { etDateString, isCurrentCoordinatorDay, resolveNextDemoDay } from "./et-days";
import { listLiveDemos, demoDaysAhead } from "./live-sync";
import { upsertConfirmItems } from "./coordinator-items";
import { coordinatorConversationLabelUpdate } from "./missive-labels";

export interface RefreshResult {
  today: string;
  nextDemoDay: string;
  confirmsUpserted: number;
  cancelsMirrored: number;
  labelUpdates: number;
  liveSyncError: string | null;
}

export interface DemoGroupLinkInput {
  groupId: string;
  internal: boolean;
  bookingId: string | null;
}

/**
 * Active demo groups that still have no Missive conversation id. Internal
 * coaching chats are never linked. A group is active when its booking is live
 * or a confirm item for today / the next demo day names it.
 */
export function unmappedActiveDemoGroupIds(input: {
  groups: DemoGroupLinkInput[];
  liveBookingIds: Set<string>;
  itemGroupIds: Set<string>;
  mappedConversationIds: Map<string, string | null>;
}): string[] {
  const ids: string[] = [];
  for (const group of input.groups) {
    if (group.internal) continue;
    const active =
      (!!group.bookingId && input.liveBookingIds.has(group.bookingId)) ||
      input.itemGroupIds.has(group.groupId);
    if (!active) continue;
    const mapped = input.mappedConversationIds.get(group.groupId);
    if (mapped) continue;
    ids.push(group.groupId);
  }
  return ids;
}

export async function linkMissingDemoConversations(
  groupIds: string[],
  deps: {
    handles(groupId: string): Promise<Set<string>>;
    discover(groupId: string, handles: Set<string>): Promise<string | null>;
    save(groupId: string, conversationId: string): Promise<void>;
  }
): Promise<Array<{ groupId: string; conversationId: string }>> {
  const linked: Array<{ groupId: string; conversationId: string }> = [];
  for (const groupId of groupIds) {
    const handles = await deps.handles(groupId);
    const conversationId = await deps.discover(groupId, handles);
    if (!conversationId) continue;
    await deps.save(groupId, conversationId);
    linked.push({ groupId, conversationId });
  }
  return linked;
}

async function linkActiveDemoConversations(today: string, nextDemoDay: string): Promise<number> {
  const [items, groups] = await Promise.all([
    prisma.demoCoordinatorItem.findMany({
      where: {
        kind: "confirm",
        listDateEt: { in: [today, nextDemoDay] },
        groupId: { not: null },
      },
      select: { groupId: true, bookingId: true },
    }),
    prisma.sendblueGroup.findMany({
      where: { internal: false },
      select: { groupId: true, bookingId: true, internal: true },
    }),
  ]);
  const itemGroupIds = new Set(items.map((item) => item.groupId).filter((id): id is string => !!id));
  const bookingIds = [
    ...groups.map((g) => g.bookingId),
    ...items.map((item) => item.bookingId),
  ].filter((id): id is string => !!id);
  const liveBookings = bookingIds.length
    ? await prisma.booking.findMany({
        where: {
          id: { in: bookingIds },
          supersededAt: null,
        },
        select: { id: true, demoDate: true },
      })
    : [];
  const liveBookingIds = new Set(
    liveBookings
      .filter((b) => {
        const day = etDateString(b.demoDate);
        return day === today || day === nextDemoDay;
      })
      .map((b) => b.id)
  );
  const mappedRows = await prisma.missiveConversation.findMany({
    where: { groupId: { in: groups.map((g) => g.groupId) } },
    select: { groupId: true, missiveConversationId: true },
  });
  const mappedConversationIds = new Map(
    mappedRows.map((row) => [row.groupId, row.missiveConversationId])
  );
  const missing = unmappedActiveDemoGroupIds({
    groups,
    liveBookingIds,
    itemGroupIds,
    mappedConversationIds,
  });
  const unmapped = await prisma.missiveConversation.findMany({
    where: { missiveConversationId: null, updatedAt: { gte: new Date(Date.now() - 7 * 86400000) } },
    select: { groupId: true },
  });
  for (const row of unmapped) if (!missing.includes(row.groupId)) missing.push(row.groupId);
  if (missing.length === 0) return 0;
  const handleEntries = await Promise.all(
    missing.map(async (groupId) => {
      const forwarded = await prisma.missiveForwardedMessage.findMany({
        where: { groupId },
        select: { sendblueHandle: true },
        take: 200,
      });
      return { groupId, handles: new Set(forwarded.map((row) => row.sendblueHandle)) };
    })
  );
  // One shared conversation-list walk (past the old 250-row cap) so unlinked
  // Today/Tomorrow SendBlue threads can be reconciled inside the cron budget.
  const discovered = await discoverConversationsForGroups(handleEntries, process.env, fetch, Date.now(), {
    budgetMs: 25_000,
    maxPages: 24,
  });
  const linked: Array<{ groupId: string; conversationId: string }> = [];
  for (const groupId of missing) {
    const conversationId = discovered.get(groupId);
    if (!conversationId) continue;
    await prisma.missiveConversation.upsert({
      where: { groupId },
      create: { groupId, missiveConversationId: conversationId },
      update: { missiveConversationId: conversationId },
    });
    linked.push({ groupId, conversationId });
  }
  return linked.length;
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
  const miaInboxLabel = process.env.MISSIVE_LABEL_MIA_INBOX_ID;
  if (missiveEnabled() && (todayLabel || tomorrowLabel || sameDayLabel || miaInboxLabel)) {
    await linkActiveDemoConversations(today, nextDemoDay);
    const conversations = await prisma.missiveConversation.findMany({
      where: { missiveConversationId: { not: null } },
      select: { groupId: true, missiveConversationId: true, demoKey: true, routedAt: true, routeReason: true },
    });
    if (conversations.length > 0) {
      const groupIds = conversations.map((c) => c.groupId);

      const [groups, demos] = await Promise.all([
        prisma.sendblueGroup.findMany({
          where: { groupId: { in: groupIds }, internal: false },
          select: { groupId: true, bookingId: true },
        }),
        scheduledDemos(now),
      ]);
      const byGroup = new Map(groups.map(g => [g.groupId, g]));
      const byKey = new Map(demos.map(d => [d.key, d]));
      const verified = new Map(demos.filter(d => d.groupId).map(d => [d.groupId, d]));
      const lookups = prodEmailFilterLookups();
      const clients = new Map<string, boolean>();
      const demoDayByGroup = new Map<string, string>();
      for (const conv of conversations) {
        const group = byGroup.get(conv.groupId);
        if (!group && !conv.groupId.startsWith("dm:")) continue;
        const demo = verified.get(conv.groupId) ?? byKey.get(conv.demoKey || "") ?? byKey.get("booking:" + group?.bookingId);
        if (!demo || !activeDemo(demo, now)) continue;
        const day = etDateString(demo.demoDate);
        if (day !== today && day !== nextDemoDay) continue;
        if (!clients.has(demo.key)) clients.set(demo.key, !!await isDemoClient(demo, lookups));
        if (clients.get(demo.key)) continue;
        demoDayByGroup.set(conv.groupId, day);
      }

      // Open same-day reschedules per group.
      const openReschedules = await prisma.demoCoordinatorItem.findMany({
        where: {
          kind: "reschedule",
          listDateEt: today,
          rebookedAt: null,
        },
        select: { groupId: true, sourceKey: true },
      });
      const openRescheduleGroups = new Set(openReschedules.map((r) => r.groupId));
      const openKeys = new Set(openReschedules.map((r) => r.sourceKey));
      // A direct reply and a group request can share one coordinator row.
      // Do not promote every conversation associated with that booking.
      const actionIds = new Set(conversations.filter(c =>
        openRescheduleGroups.has(c.groupId) ||
        (c.routeReason === "request" && c.routedAt && isCurrentCoordinatorDay(c.routedAt, now) &&
         c.demoKey && openKeys.has(c.demoKey))
      ).map(c => c.missiveConversationId));

      const updates: LabelUpdate[] = [];
      for (const conv of conversations) {
        const demoDay = demoDayByGroup.get(conv.groupId) ?? null;
        // Follows the NEXT DEMO DAY, not literal tomorrow — Friday labels
        // Monday's confirms so the left rail matches the sidebar.
        const { add, remove } = coordinatorConversationLabelUpdate({
          demoDay,
          today,
          nextDemoDay,
          hasOpenReschedule: actionIds.has(conv.missiveConversationId),
          labels: {
            today: todayLabel,
            tomorrow: tomorrowLabel,
            sameDay: sameDayLabel,
            miaInbox: miaInboxLabel,
          },
        });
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

  try {
    await reconcileDemoEmails(now);
  } catch {
    errors.push("demo_email_reconciliation_failed");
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
