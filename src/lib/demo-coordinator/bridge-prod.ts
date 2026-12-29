// Production wiring for the SendBlue → Missive bridge hook. The SendBlue
// webhook calls runSendblueBridgeHook AFTER all existing behavior; this wrapper
// awaits the bridge with a hard 5s budget inside a catch-everything (including
// Prisma P2021 before the migration is applied) so the webhook's response can
// never change. No fire-and-forget promises — serverless would kill them.

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  missiveEnabled,
  postCustomChannelMessage,
  setConversationLabelsBatch,
} from "@/lib/missive";
import {
  processSendblueForMissive,
  type BridgeDeps,
  type BridgeResult,
  type SendbluePayloadLike,
} from "./sendblue-bridge";
import { bookingPhoneFilters, canonicalSourceKey } from "./keys";
import { catchUpMissedTexts, catchupSince, type CatchupMessage, type CatchupResult } from "./bridge-catchup";
import { listMessages, SENDBLUE_LINE } from "@/lib/sendblue";
import {
  classifyInboundGroup,
  internalGroupConfigFromEnv,
  participantsToStore,
} from "@/lib/confirmations/internal-group";
import { etDateString, shiftYmd } from "./et-days";
import { upsertRescheduleItem } from "./coordinator-items";
import {
  formatSendblueThreadTitle,
  pickLeadName,
} from "./thread-title";
import { updateConversationSubjects } from "@/lib/missive";
import { groupLookupPhones, resolveTextThreadProspectName } from "./group-booking";
import { preferProspectDisplayName } from "./prospect-name";
import { prospectPhonesFromGroup } from "./team-phones";
import { sameDayRescheduleLabelIds, withMiaInboxParent } from "./missive-labels";

const HOOK_BUDGET_MS = 5000;

const bookingSelect = {
  id: true,
  prospectName: true,
  prospectEmail: true,
  prospectPhone: true,
  demoDate: true,
  demo: { select: { closer: { select: { name: true } } } },
} as const;

async function bookingForGroup(groupId: string) {
  const group = await prisma.sendblueGroup.findUnique({
    where: { groupId },
    select: { bookingId: true, prospectPhone: true, participants: true },
  });
  if (!group) {
    return {
      group: null,
      booking: null,
      itemName: null as string | null,
      prospectPhone: null as string | null,
      closerName: null as string | null,
    };
  }
  let booking = group.bookingId
    ? await prisma.booking.findUnique({
        where: { id: group.bookingId },
        select: bookingSelect,
      })
    : null;
  const phones = groupLookupPhones(group);
  if (!booking && phones.length > 0) {
    booking = await prisma.booking.findFirst({
      where: {
        supersededAt: null,
        OR: phones.flatMap(bookingPhoneFilters),
        demoDate: { gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
      },
      orderBy: { demoDate: "desc" },
      select: bookingSelect,
    });
  }
  let itemName: string | null = null;
  let itemCloser: string | null = null;
  try {
    const item = await prisma.demoCoordinatorItem.findFirst({
      where: { groupId },
      orderBy: { updatedAt: "desc" },
      select: { prospectName: true, closerName: true },
    });
    itemName = item?.prospectName ?? null;
    itemCloser = item?.closerName ?? null;
  } catch {
    itemName = null;
  }
  const prospectPhone = booking?.prospectPhone || phones[0] || null;
  return {
    group,
    booking,
    itemName,
    prospectPhone,
    closerName: booking?.demo?.closer?.name ?? itemCloser,
  };
}

function prodDeps(): BridgeDeps {
  return {
    enabled: () => missiveEnabled(),
    now: () => new Date(),
    async isDemoLinked(groupId) {
      const { booking } = await bookingForGroup(groupId);
      if (booking) return true;
      const item = await prisma.demoCoordinatorItem.findFirst({
        where: { groupId },
        select: { id: true },
      });
      return !!item;
    },
    db: {
      async findOutboundByHandle(handle) {
        return prisma.missiveOutboundSend.findUnique({
          where: { sendblueMessageHandle: handle },
          select: { id: true, sendblueMessageHandle: true },
        });
      },
      async findRecentOutboundByContent(groupId, hash, since) {
        return prisma.missiveOutboundSend.findFirst({
          where: {
            groupId,
            contentHash: hash,
            status: { in: ["pending", "sent"] },
            createdAt: { gte: since },
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, sendblueMessageHandle: true },
        });
      },
      async backfillOutboundHandle(id, handle) {
        try {
          await prisma.missiveOutboundSend.update({
            where: { id },
            data: { sendblueMessageHandle: handle },
          });
        } catch (err) {
          // A unique collision just means another echo won the backfill.
          if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) {
            throw err;
          }
        }
      },
      async claimForwarded(handle, groupId, direction) {
        try {
          await prisma.missiveForwardedMessage.create({
            data: { sendblueHandle: handle, groupId, direction },
          });
          return "claimed";
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            return "duplicate";
          }
          throw err;
        }
      },
      async releaseForwarded(handle) {
        await prisma.missiveForwardedMessage
          .delete({ where: { sendblueHandle: handle } })
          .catch(() => {});
      },
      async upsertConversation(groupId) {
        return prisma.missiveConversation.upsert({
          where: { groupId },
          create: { groupId },
          update: {},
          select: { missiveConversationId: true },
        });
      },
      async saveConversationId(groupId, conversationId) {
        await prisma.missiveConversation.update({
          where: { groupId },
          data: { missiveConversationId: conversationId },
        });
        try {
          const { booking, itemName, closerName } = await bookingForGroup(groupId);
          const subject = formatSendblueThreadTitle(
            pickLeadName(
              preferProspectDisplayName(booking?.prospectName, itemName),
              booking?.prospectName,
              itemName
            ),
            { demoDate: booking?.demoDate, closerName }
          );
          if (subject) await updateConversationSubjects([{ id: conversationId, subject }]);
        } catch {
          // Title backfill is best-effort; the mapping itself already saved.
        }
      },
    },
    async threadMeta(groupId) {
      try {
        const { booking, itemName, prospectPhone, closerName } = await bookingForGroup(groupId);
        const leadName = pickLeadName(
          preferProspectDisplayName(booking?.prospectName, itemName),
          booking?.prospectName,
          itemName
        );
        const subject = formatSendblueThreadTitle(leadName, {
          demoDate: booking?.demoDate,
          closerName,
        });
        const labelIds: string[] = [];
        if (booking) {
          const demoEt = etDateString(booking.demoDate);
          const todayEt = etDateString(new Date());
          if (demoEt === todayEt && process.env.MISSIVE_LABEL_TODAYS_DEMOS_ID) {
            labelIds.push(process.env.MISSIVE_LABEL_TODAYS_DEMOS_ID);
          } else if (
            demoEt === shiftYmd(todayEt, 1) &&
            process.env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID
          ) {
            // Approximation of Next Demo Day for brand-new threads; the 10-min
            // cron reconciles weekend gaps.
            labelIds.push(process.env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID);
          }
        }
        return {
          fromName: leadName,
          prospectPhone,
          closerName,
          subject,
          labelIds: withMiaInboxParent(labelIds),
        };
      } catch {
        return { fromName: null, prospectPhone: null, closerName: null, subject: null, labelIds: [] };
      }
    },
    post: (opts) => postCustomChannelMessage(opts),
    async onRescheduleIntent(intent, groupId, conversationId) {
      const { booking, itemName, prospectPhone, group } = await bookingForGroup(groupId);
      const fallbackPhone = prospectPhone || prospectPhonesFromGroup(group || {})[0] || null;
      await upsertRescheduleItem({
        sourceKey: canonicalSourceKey(
          booking ? { bookingId: booking.id } : { sendblueGroupId: groupId }
        ),
        bookingId: booking?.id ?? null,
        demoDate: booking?.demoDate ?? null,
        prospectName: resolveTextThreadProspectName({
          bookingName: booking?.prospectName,
          itemName,
          prospectPhone: booking?.prospectPhone ?? fallbackPhone,
          fallbackPhone,
        }),
        prospectEmail: booking?.prospectEmail ?? null,
        prospectPhone: booking?.prospectPhone ?? fallbackPhone,
        groupId,
        rescheduleReason: "keyword",
        source: "text",
        addedBy: "sendblue_inbound",
      });
      const labels = sameDayRescheduleLabelIds();
      if (conversationId && labels.length) {
        await setConversationLabelsBatch([{ id: conversationId, addSharedLabels: labels }]);
      }
    },
  };
}

/**
 * Safe entry point for the SendBlue webhook. Never throws, never exceeds ~5s.
 */
export async function runSendblueBridgeHook(
  body: SendbluePayloadLike,
  internal: boolean
): Promise<BridgeResult | { action: "hook_error" | "hook_timeout" }> {
  if (!missiveEnabled()) return { action: "disabled" };
  try {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ action: "hook_timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ action: "hook_timeout" }), HOOK_BUDGET_MS);
    });
    const result = await Promise.race([
      processSendblueForMissive(body, { internal }, prodDeps()),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    return result;
  } catch (err) {
    // Includes Prisma P2021 while the migration is unapplied — webhook unaffected.
    console.error("sendblue bridge hook error:", err instanceof Error ? err.message : "error");
    return { action: "hook_error" };
  }
}

/** Cron entry: forward inbound texts the webhook missed. Never throws. */
export async function runBridgeCatchup(now = new Date()): Promise<CatchupResult | null> {
  const window = catchupSince(now);
  if (!window || !missiveEnabled()) return null;
  try {
    const cfg = internalGroupConfigFromEnv();
    if (cfg.error) return null; // cannot tell coaching chats apart; fail closed
    return await catchUpMissedTexts(
      {
        now: () => now,
        listMessages: async () => (await listMessages(window.maxMessages)) as CatchupMessage[],
        async alreadyForwarded(handles) {
          const rows = await prisma.missiveForwardedMessage.findMany({
            where: { sendblueHandle: { in: handles } },
            select: { sendblueHandle: true },
          });
          return new Set(rows.map((r) => r.sendblueHandle));
        },
        async ensureGroup(m) {
          const groupId = m.group_id!;
          const existing = await prisma.sendblueGroup.findUnique({ where: { groupId } });
          const explicit = Array.isArray(m.participants) && m.participants.length > 0;
          const participants = explicit ? m.participants! : [];
          const match = classifyInboundGroup({
            groupId,
            participants,
            participantsExplicit: explicit,
            lineNumber: SENDBLUE_LINE,
            groups: cfg.groups,
            alreadyInternal: existing?.internal === true,
            alreadyName: existing?.internalName,
          });
          if (match.internal) return true;
          if (!existing) {
            if (!explicit) return true; // unknown roster: leave it alone
            const numbers = participantsToStore(participants, SENDBLUE_LINE);
            await prisma.sendblueGroup.upsert({
              where: { groupId },
              update: {},
              create: {
                groupId,
                participants: JSON.stringify(numbers),
                prospectPhone: numbers[0] ?? null,
                lastInboundAt: m.date_sent ? new Date(m.date_sent) : null,
              },
            });
          }
          return false;
        },
        bridge: prodDeps(),
      },
      { since: window.since }
    );
  } catch (err) {
    console.error("sendblue bridge catch-up error:", err instanceof Error ? err.message : "error");
    return null;
  }
}

export { bookingForGroup };
