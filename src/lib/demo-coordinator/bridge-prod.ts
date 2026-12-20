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
import { canonicalSourceKey, normalizePhone10 } from "./keys";
import { etDateString, shiftYmd } from "./et-days";
import { upsertRescheduleItem } from "./coordinator-items";

const HOOK_BUDGET_MS = 5000;

function formatEtTime(date: Date): string {
  return (
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(date) + " ET"
  );
}

async function bookingForGroup(groupId: string) {
  const group = await prisma.sendblueGroup.findUnique({
    where: { groupId },
    select: { bookingId: true, prospectPhone: true },
  });
  if (!group) return { group: null, booking: null };
  let booking = group.bookingId
    ? await prisma.booking.findUnique({
        where: { id: group.bookingId },
        select: { id: true, prospectName: true, prospectEmail: true, prospectPhone: true, demoDate: true },
      })
    : null;
  if (!booking) {
    const ten = normalizePhone10(group.prospectPhone);
    if (ten) {
      booking = await prisma.booking.findFirst({
        where: {
          supersededAt: null,
          prospectPhone: { contains: ten },
          demoDate: { gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
        },
        orderBy: { demoDate: "desc" },
        select: { id: true, prospectName: true, prospectEmail: true, prospectPhone: true, demoDate: true },
      });
    }
  }
  return { group, booking };
}

function prodDeps(): BridgeDeps {
  return {
    enabled: () => missiveEnabled(),
    now: () => new Date(),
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
      },
    },
    async threadMeta(groupId) {
      try {
        const { booking } = await bookingForGroup(groupId);
        if (!booking) return { fromName: null, subject: null, labelIds: [] };
        const subject = `${booking.prospectName} · ${formatEtTime(booking.demoDate)}`;
        const demoEt = etDateString(booking.demoDate);
        const todayEt = etDateString(new Date());
        const labelIds: string[] = [];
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
        return { fromName: booking.prospectName, subject, labelIds };
      } catch {
        return { fromName: null, subject: null, labelIds: [] };
      }
    },
    post: (opts) => postCustomChannelMessage(opts),
    async onRescheduleIntent(intent, groupId, conversationId) {
      const { booking } = await bookingForGroup(groupId);
      await upsertRescheduleItem({
        sourceKey: canonicalSourceKey(
          booking ? { bookingId: booking.id } : { sendblueGroupId: groupId }
        ),
        bookingId: booking?.id ?? null,
        demoDate: booking?.demoDate ?? null,
        prospectName: booking?.prospectName ?? "Unknown (text thread)",
        prospectEmail: booking?.prospectEmail ?? null,
        prospectPhone: booking?.prospectPhone ?? null,
        groupId,
        rescheduleReason: "keyword",
        source: "text",
        addedBy: "sendblue_inbound",
      });
      const label = process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID;
      if (conversationId && label) {
        await setConversationLabelsBatch([{ id: conversationId, addSharedLabels: [label] }]);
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
