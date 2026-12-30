import { prisma } from "@/lib/db";
import { getSharedLabelIds, setConversationLabelsBatch } from "@/lib/missive";
import { decideEmailFilter, parseIncomingEmailPayload, emailFilterEnabled, type EmailFilterDecision, type IncomingEmail } from "./email-filter";
import { enrichEmailFromMissive, prodEmailFilterLookups } from "./email-filter-prod";
import { emailLabelsFor, emailRecord, needsChange, removableEmailLabels, retryableEmail, wantedEmails } from "./email-lifecycle";
import { demoEmailRouteLabelIds } from "./missive-labels";
import { etDateString, etDayBoundsUtc, isCurrentCoordinatorDay } from "./et-days";
import { HOUR } from "./routing";
import { scheduledDemos } from "./routing-prod";

export async function rememberEmail(email: IncomingEmail, decision: EmailFilterDecision, now = new Date()) {
  const { conversationId, messageId } = email;
  if (!conversationId || !messageId) return null;
  if (email.receivedAt && !isCurrentCoordinatorDay(email.receivedAt, now)) return null;
  if (retryableEmail(email, decision)) {
    await prisma.missiveDemoRetry.createMany({
      data: [{ messageId, conversationId, receivedAt: email.receivedAt ?? now }],
      skipDuplicates: true,
    });
    return null;
  }

  // Recompute against the winner of a concurrent webhook. A blind timestamp
  // upsert could let a pleasantry overwrite a cancellation still awaiting work.
  for (let attempt = 0; attempt < 3; attempt++) {
    const old = await prisma.missiveDemoEmail.findUnique({ where: { conversationId } });
    const row = emailRecord(email, decision, now, old);
    if (!row) return null;
    const result = old
      ? await prisma.missiveDemoEmail.updateMany({
          where: { conversationId, messageId: old.messageId, dirty: old.dirty, labeled: old.labeled },
          data: row,
        })
      : await prisma.missiveDemoEmail.createMany({ data: [row], skipDuplicates: true });
    if (result.count) return row;
  }
  throw new Error("demo_email_contention");
}

export async function markEmailApplied(conversationId: string, messageId: string, labeled: boolean) {
  const result = await prisma.missiveDemoEmail.updateMany({
    where: { conversationId, messageId }, data: { labeled, dirty: false },
  });
  // A newer webhook raced the PATCH. Reconcile against it on the next tick.
  if (!result.count) await prisma.missiveDemoEmail.updateMany({ where: { conversationId }, data: { labeled, dirty: true } });
}

// The invite may arrive before the booking feed. Never infer a booking
// from the invitation itself or persist the email body.
async function retryEarlyReplies(now: Date) {
  const midnight = etDayBoundsUtc(etDateString(now)).startUtc;
  const cutoff = new Date(Math.max(+midnight, +now - HOUR));
  await prisma.missiveDemoRetry.deleteMany({ where: { receivedAt: { lt: cutoff } } });
  const queue = await prisma.missiveDemoRetry.findMany({
    take: 12,
    orderBy: [{ lastAttemptAt: { sort: "asc", nulls: "first" } }, { receivedAt: "asc" }],
  });
  if (!queue.length) return;
  const demos = await scheduledDemos(now);
  const lookups = { ...prodEmailFilterLookups(), findBookedProspects: async () => demos };
  const started = Date.now();
  for (const item of queue) {
    if (Date.now() - started > 10000) break;
    // Rotate unresolved entries behind untried ones even on network failures.
    await prisma.missiveDemoRetry.updateMany({ where: { messageId: item.messageId }, data: { lastAttemptAt: now } });
    const email = parseIncomingEmailPayload({
      conversation: { id: item.conversationId }, latest_message: { id: item.messageId },
    });
    if (!email) continue;
    try {
      const enriched = await enrichEmailFromMissive({ ...email, receivedAt: item.receivedAt });
      const decision = await decideEmailFilter(enriched, lookups, { now });
      if (decision.action !== "route_to_mia") continue;
      await rememberEmail(enriched, decision, now);
      await prisma.missiveDemoRetry.deleteMany({ where: { messageId: item.messageId } });
    } catch {
      console.warn("demo email retry deferred", { conversationId: item.conversationId });
    }
  }
}

export async function reconcileDemoEmails(now: Date) {
  const labels = demoEmailRouteLabelIds();
  if (!emailFilterEnabled() || !labels.length || !process.env.MISSIVE_API_TOKEN) return;
  try {
    await retryEarlyReplies(now);
  } catch {
    // A retry outage must not prevent the midnight rollover.
    console.warn("demo email retry queue deferred");
  }
  const rows = await prisma.missiveDemoEmail.findMany({ where: { OR: [{ labeled: true }, { dirty: true }] } });
  if (!rows.length) return;
  const keys = [...new Set(rows.map(r => r.demoKey))];
  const [demos, frozen, rebooked] = await Promise.all([
    scheduledDemos(now),
    prisma.booking.findMany({
      where: { id: { in: keys.filter(k => k.startsWith("booking:")).map(k => k.slice(8)) },
        OR: [{ supersededAt: { not: null } }, { demo: { status: { in: ["showed", "rescheduled"] } } }] },
      select: { id: true },
    }),
    prisma.demoCoordinatorItem.findMany({
      where: { kind: "reschedule", listDateEt: etDateString(now), sourceKey: { in: keys }, rebookedAt: { not: null } },
      select: { sourceKey: true, rebookedAt: true },
    }),
  ]);
  const resolved = new Set(frozen.map(b => "booking:" + b.id));
  const rebookedAt = new Map(rebooked.map(r => [r.sourceKey, r.rebookedAt!]));
  const wanted = wantedEmails(rows, demos, now, resolved);
  const pending = rows.map(row => {
    const rebooked = rebookedAt.get(row.demoKey);
    const keep = wanted.has(row.conversationId) && (!rebooked || rebooked < row.receivedAt);
    return { row, keep };
  }).filter(({ row, keep }) => keep !== row.labeled || row.dirty);

  // Prioritize missing additions. Process at most four reads concurrently
  // under Missive's five-request limit. One missing conversation cannot block
  // the rest of the day's transitions.
  pending.sort((a, b) => Number(b.keep) - Number(a.keep));
  const started = Date.now();
  for (let i = 0; i < pending.length; i += 4) {
    if (Date.now() - started > 20000) break;
    await Promise.all(pending.slice(i, i + 4).map(async ({ row, keep }) => {
      const id = row.conversationId;
      // A dirty row may have been accepted remotely even if the PATCH timed
      // out or the process exited before saving its acknowledgement. Check
      // the actual labels before retiring it. A mismatched slot was never
      // posted, so let booking sync catch up without touching older labels.
      if (!keep && !row.labeled && row.noticeTime && +row.noticeTime !== +row.demoDate) {
        if (+now - +row.receivedAt < HOUR && isCurrentCoordinatorDay(row.receivedAt, now)) return;
        await markEmailApplied(id, row.messageId, false);
        return;
      }
      if (!keep && process.env.MISSIVE_DEMO_EMAIL_CLEANUP !== "true") {
        console.info("would unlabel demo email", { conversationId: id, reason: row.reason });
        return;
      }
      let remove: string[] | undefined;
      if (!keep) {
        const actual = await getSharedLabelIds(id);
        if (!actual || (needsChange(row.kind) && !process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID &&
            actual.includes(process.env.MISSIVE_LABEL_MIA_INBOX_ID || ""))) {
          // Includes merged threads, missing label configuration and read
          // failures. Leave these enrolled for retry or explicit review.
          console.warn("demo email removal deferred", { conversationId: id });
          return;
        }
        remove = removableEmailLabels(actual, process.env, needsChange(row.kind));
      }
      // A new cancellation may have arrived during the calendar or label read.
      const current = await prisma.missiveDemoEmail.findUnique({
        where: { conversationId: id }, select: { messageId: true, demoKey: true },
      });
      if (current?.messageId !== row.messageId || current.demoKey !== row.demoKey) return;
      if (keep || remove?.length) {
        const [result] = await setConversationLabelsBatch([{
          id, addSharedLabels: keep ? emailLabelsFor(row, now) : undefined, removeSharedLabels: remove,
        }]);
        if (!result?.ok) return;
      }
      await markEmailApplied(id, row.messageId, keep);
    }));
  }
}
