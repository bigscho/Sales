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
} from "@/lib/missive";
import {
  processSendblueForMissive,
  type BridgeDeps,
  type BridgeResult,
  type SendbluePayloadLike,
} from "./sendblue-bridge";
import { inboundOptOutIdentity, saveOptOut } from "@/lib/confirmations/opt-out";
import { scheduledDemos } from "./routing-prod";
import { activeDemo, type ScheduledDemo } from "./routing";
import { prepareHistory, previousTeamText, textDemo, textRoute, type DirectRoute } from "./text-routing";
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
import { logBridgeSkip } from "./sendblue-bridge";

const HOOK_BUDGET_MS = 5000;

function prodDeps(history: CatchupMessage[] = [], direct = new Map<string, DirectRoute>(), now = new Date()): BridgeDeps {
  // One candidate snapshot per webhook or catch-up batch.
  let snapshot: Promise<ScheduledDemo[]> | undefined;
  const linked = new Map<string, ScheduledDemo>();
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
      if (!dm && groupId.startsWith("dm:")) {
        logBridgeSkip(groupId, "direct_unverified");
        return false;
      }
      const group = dm ? null : await prisma.sendblueGroup.findUnique({ where: { groupId } });
      if (!dm && !group) {
        logBridgeSkip(groupId, "unknown_group");
        return false;
      }
      if (!dm && group?.internal) {
        logBridgeSkip(groupId, "internal_group");
        return false;
      }
      const phones = dm ? [normalizePhone10(dm.phone)!] : groupLookupPhones(group!);
      snapshot ??= scheduledDemos(now);
      const demo = textDemo(await snapshot, groupId, group?.bookingId ?? null, phones, now);
      if (!demo) {
        logBridgeSkip(groupId, "no_demo");
        return false;
      }
      const client = await isDemoClient(demo, lookups);
      if (client) {
        // Existing-client exclusion stays in place. Log the reason only.
        logBridgeSkip(groupId, client.reason || "existing_client");
        return false;
      }
      const open = !demo.openRequest && await prisma.demoCoordinatorItem.findFirst({
        where: { kind: "reschedule", groupId, rebookedAt: null, listDateEt: etDateString(now) },
        select: { id: true },
      });
      linked.set(groupId, open ? { ...demo, openRequest: true } : demo);
      return true;
    },
    async isUpcomingDemo(groupId) {
      const demo = linked.get(groupId);
      return !!demo && activeDemo(demo, now);
    },
    async route(groupId, message) {
      // Scope live lookups to the conversation. A busy unrelated campaign
      // can push a scheduling question off the first page of account history.
      const messages = !history.length && !message.is_outbound && String(message.content || "").length < 80
        ? await listMessages(100, groupId).catch(() => []) : history;
      return textRoute(linked.get(groupId)!, message, now, previousTeamText(messages, message, now));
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
      async upsertConversation(groupId, reason) {
        const dm = direct.get(groupId);
        const route = {
          demoKey: linked.get(groupId)!.key, routeReason: reason, routedAt: reason === "request" ? now : null,
          directPhone: dm?.phone, directLine: dm?.line,
        };
        return prisma.missiveConversation.upsert({
          where: { groupId },
          create: { groupId, ...route },
          // Ordinary replies cannot renew or erase a request.
          update: reason === "request" ? route : {},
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
        labelIds,
      };
    },
    post: (opts) => postCustomChannelMessage(opts),
    async onRescheduleIntent(_intent, groupId, _conversationId, inboundAt) {
      const demo = linked.get(groupId)!;
      const item = await upsertRescheduleItem({
        now, inboundAt,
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
      return !item.rebookedAt;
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
  if (!missiveEnabled()) {
    logBridgeSkip(body.group_id, "disabled");
    return { action: "disabled" };
  }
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
    if (result.action === "hook_timeout") logBridgeSkip(body.group_id, "hook_timeout");
    return result;
  } catch (err) {
    // Includes Prisma P2021 while the migration is unapplied — webhook unaffected.
    console.error("sendblue bridge hook error:", err instanceof Error ? err.message : "error");
    logBridgeSkip(body.group_id, "hook_error");
    return { action: "hook_error" };
  }
}

/** Cron entry: forward inbound texts the webhook missed. Never throws. */
export async function runBridgeCatchup(now = new Date()): Promise<CatchupResult | null> {
  const window = catchupSince(now);
  if (!window || !missiveEnabled()) {
    console.info("missive bridge catch-up skipped", { reason: !window ? "catchup_off" : "disabled" });
    return null;
  }
  try {
    const cfg = internalGroupConfigFromEnv();
    if (cfg.error) {
      // cannot tell coaching chats apart; fail closed
      console.info("missive bridge catch-up skipped", { reason: "internal_config" });
      return null;
    }
    const { history, direct } = prepareHistory(await listMessages(window.maxMessages));
    for (const message of history) {
      // STOP applies even when the live webhook was missed, the text is
      // too recent to mirror, or the conversation has no active demo.
      if (message.is_outbound || !message.date_sent || !(Date.parse(message.date_sent) >= +window.since)) continue;
      const groupId = message.group_id!;
      const dm = direct.get(groupId);
      const optOut = inboundOptOutIdentity({
        fromNumber: dm?.phone ?? String(message.from_number || message.number || ""),
        groupId, optedOut: message.opted_out === true,
        content: typeof message.content === "string" ? message.content : null,
      });
      if (!optOut) continue;
      if (!dm) {
        const known = await prisma.sendblueGroup.findUnique({ where: { groupId }, select: { internal: true } });
        const internal = classifyInboundGroup({
          groupId, groups: cfg.groups, lineNumber: SENDBLUE_LINE,
          participants: message.participants ?? [], participantsExplicit: Array.isArray(message.participants),
          alreadyInternal: known?.internal === true,
        });
        if (internal.internal) continue;
      }
      await saveOptOut(optOut);
    }
    const catchup = await catchUpMissedTexts(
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
        bridge: prodDeps(history, direct, now),
      },
      { since: window.since }
    );
    console.info("missive bridge catch-up", {
      forwarded: catchup.forwarded,
      skipped: catchup.skipped,
      failed: catchup.failed,
      deferred: catchup.deferred,
    });
    return catchup;
  } catch (err) {
    console.error("sendblue bridge catch-up error:", err instanceof Error ? err.message : "error");
    return null;
  }
}
