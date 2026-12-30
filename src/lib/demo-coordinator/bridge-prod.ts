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
import { recordInboundOptOut } from "@/lib/confirmations/opt-out";
import { scheduledDemos } from "./routing-prod";
import { activeDemo, type ScheduledDemo } from "./routing";
import { prepareHistory, textDemo, textReason, type DirectRoute } from "./text-routing";
import { prodEmailFilterLookups } from "./email-filter-prod";
import { isDemoClient } from "./email-filter";
import { normalizePhone10 } from "./keys";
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
import { groupLookupPhones } from "./group-booking";
import { sameDayRescheduleLabelIds, withMiaInboxParent } from "./missive-labels";

const HOOK_BUDGET_MS = 5000;

function prodDeps(history: CatchupMessage[] = [], direct = new Map<string, DirectRoute>()): BridgeDeps {
  // One candidate snapshot per webhook or catch-up batch.
  const now = new Date();
  let snapshot: Promise<ScheduledDemo[]> | undefined;
  const linked = new Map<string, ScheduledDemo>();
  const reasons = new Map<string, string>();
  const lookups = prodEmailFilterLookups();
  function title(groupId: string) {
    const { name, demoDate, closerName } = linked.get(groupId)!;
    return formatSendblueThreadTitle(pickLeadName(name), { demoDate, closerName });
  }
  return {
    enabled: () => missiveEnabled(),
    now: () => now,
    async isDemoLinked(groupId) {
      const dm = direct.get(groupId);
      if (!dm && groupId.startsWith("dm:")) return false;
      const group = dm ? null : await prisma.sendblueGroup.findUnique({ where: { groupId } });
      if (!dm && (!group || group.internal)) return false;
      const phones = dm ? [normalizePhone10(dm.phone)!] : groupLookupPhones(group!);
      snapshot ??= scheduledDemos(now);
      const demo = textDemo(await snapshot, groupId, group?.bookingId ?? null, phones, now);
      if (!demo || await isDemoClient(demo, lookups)) return false;
      const open = !demo.openRequest && await prisma.demoCoordinatorItem.findFirst({
        where: { kind: "reschedule", groupId, rebookedAt: null, createdAt: { gte: new Date(+now - 14 * 86400000) } },
        select: { id: true },
      });
      linked.set(groupId, open ? { ...demo, openRequest: true } : demo);
      return true;
    },
    async relevant(groupId, message) {
      const at = message.date_sent ? Date.parse(message.date_sent) : +now;
      // A bare answer to an outbound promotion needs the same context on
      // the live path and the catch-up path. History is already loaded on cron.
      const messages = !history.length && !message.is_outbound && String(message.content || "").length < 80
        ? await listMessages(100).catch(() => []) : history;
      const previous = messages.filter(m => m.group_id === groupId && m.is_outbound && m.date_sent &&
        Date.parse(m.date_sent) < at && at - Date.parse(m.date_sent) < 7 * 86400000)
        .sort((a, b) => Date.parse(b.date_sent!) - Date.parse(a.date_sent!))[0];
      const reason = textReason(linked.get(groupId)!, message, now, String(previous?.content || ""));
      if (!reason) return false;
      reasons.set(groupId, reason);
      return true;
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
        const dm = direct.get(groupId);
        const route = {
          demoKey: linked.get(groupId)!.key, routeReason: reasons.get(groupId), routedAt: now,
          directPhone: dm?.phone, directLine: dm?.line,
        };
        return prisma.missiveConversation.upsert({
          where: { groupId },
          create: { groupId, ...route },
          update: route,
          select: { missiveConversationId: true },
        });
      },
      async saveConversationId(groupId, conversationId) {
        await prisma.missiveConversation.update({
          where: { groupId },
          data: { missiveConversationId: conversationId },
        });
        try {
          const subject = title(groupId);
          if (subject) await updateConversationSubjects([{ id: conversationId, subject }]);
        } catch {
          // Title backfill is best-effort; the mapping itself already saved.
        }
      },
    },
    async threadMeta(groupId) {
      const demo = linked.get(groupId)!;
      const labelIds: string[] = [];
      if (activeDemo(demo, now)) {
        const day = etDateString(demo.demoDate);
        const today = etDateString(now);
        if (day === today && process.env.MISSIVE_LABEL_TODAYS_DEMOS_ID) {
          labelIds.push(process.env.MISSIVE_LABEL_TODAYS_DEMOS_ID);
        } else if (day === shiftYmd(today, 1) && process.env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID) {
          labelIds.push(process.env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID);
        }
      }
      return {
        fromName: demo.name,
        prospectPhone: demo.phone,
        closerName: demo.closerName,
        subject: title(groupId),
        labelIds: withMiaInboxParent(labelIds.length ? labelIds : [process.env.MISSIVE_LABEL_MIA_INBOX_ID]),
      };
    },
    post: (opts) => postCustomChannelMessage(opts),
    async onRescheduleIntent(intent, groupId, conversationId) {
      const demo = linked.get(groupId)!;
      await upsertRescheduleItem({
        sourceKey: demo.key,
        bookingId: demo.key.startsWith("booking:") ? demo.key.slice(8) : null,
        demoDate: demo.demoDate,
        prospectName: demo.name,
        prospectEmail: demo.email,
        prospectPhone: demo.phone,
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
    const { history, direct } = prepareHistory(await listMessages(window.maxMessages) as CatchupMessage[]);
    for (const message of history) {
      const dm = direct.get(message.group_id!);
      if (!dm || message.is_outbound || !message.date_sent || new Date(message.date_sent) < window.since) continue;
      await recordInboundOptOut({
        fromNumber: dm.phone, groupId: message.group_id, optedOut: message.opted_out,
        content: typeof message.content === "string" ? message.content : null,
      });
    }
    return await catchUpMissedTexts(
      {
        now: () => now,
        listMessages: async () => history,
        async alreadyForwarded(handles) {
          const rows = await prisma.missiveForwardedMessage.findMany({
            where: { sendblueHandle: { in: handles } },
            select: { sendblueHandle: true },
          });
          return new Set(rows.map((r) => r.sendblueHandle));
        },
        async ensureGroup(m) {
          const groupId = m.group_id!;
          if (direct.has(groupId)) return false;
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
        bridge: prodDeps(history, direct),
      },
      { since: window.since }
    );
  } catch (err) {
    console.error("sendblue bridge catch-up error:", err instanceof Error ? err.message : "error");
    return null;
  }
}
