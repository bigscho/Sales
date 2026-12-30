import { prisma } from "@/lib/db";
import { getSharedLabelIds, setConversationLabelsBatch } from "@/lib/missive";
import { decideEmailFilter, parseIncomingEmailPayload, emailFilterEnabled, type EmailFilterDecision, type IncomingEmail } from "./email-filter";
import { enrichEmailFromMissive, prodEmailFilterLookups } from "./email-filter-prod";
import { emailLabelsFor, emailRecord, removableEmailLabels, wantedEmails } from "./email-lifecycle";
import { demoEmailRouteLabelIds } from "./missive-labels";
import { isCurrentCoordinatorDay } from "./et-days";
import { scheduledDemos } from "./routing-prod";

export async function rememberEmail(email: IncomingEmail, decision: EmailFilterDecision) {
  if (!email.conversationId || !email.messageId) return null;
  if (email.receivedAt && !isCurrentCoordinatorDay(email.receivedAt, new Date())) return null;
  if (decision.reason === "no_unique_demo" && /\b(?:invite|invitation|demo|reschedule|declined|tentative|appointment|call starting)\b/i.test(email.subject + " " + email.preview)) {
    await prisma.missiveDemoRetry.createMany({
      data: [{ messageId: email.messageId, conversationId: email.conversationId, receivedAt: email.receivedAt ?? new Date() }],
      skipDuplicates: true,
    });
    return null;
  }
  const conversationId = email.conversationId;
  const old = await prisma.missiveDemoEmail.findUnique({ where: { conversationId } });
  const row = emailRecord(email, decision, new Date(), old);
  if (!row) return null;
  if (!old) {
    const result = await prisma.missiveDemoEmail.createMany({ data: [row], skipDuplicates: true });
    if (result.count) return row;
  }
  const data = { ...row, labeled: undefined }; // Preserve the last acknowledged remote state.
  const result = await prisma.missiveDemoEmail.updateMany({
    where: { conversationId, receivedAt: { lt: row.receivedAt } }, data,
  });
  return result.count ? row : null;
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
  await prisma.missiveDemoRetry.deleteMany({ where: { receivedAt: { lt: new Date(+now - 3600000) } } });
  const queue = await prisma.missiveDemoRetry.findMany({ take: 12, orderBy: { receivedAt: "asc" } });
  const started = Date.now();
  for (const item of queue) {
    if (Date.now() - started > 10000) break;
    if (!isCurrentCoordinatorDay(item.receivedAt, now)) continue;
    const email = parseIncomingEmailPayload({
      conversation: { id: item.conversationId }, latest_message: { id: item.messageId },
    });
    if (!email) continue;
    const enriched = await enrichEmailFromMissive({ ...email, receivedAt: item.receivedAt });
    const decision = await decideEmailFilter(enriched, prodEmailFilterLookups(), { now });
    if (decision.action !== "route_to_mia") continue;
    await rememberEmail(enriched, decision);
    await prisma.missiveDemoRetry.deleteMany({ where: { messageId: item.messageId } });
  }
}

export async function reconcileDemoEmails(now: Date) {
  const labels = demoEmailRouteLabelIds();
  if (!emailFilterEnabled() || !labels.length || !process.env.MISSIVE_API_TOKEN) return;
  await retryEarlyReplies(now);
  const rows = await prisma.missiveDemoEmail.findMany({ where: { OR: [{ labeled: true }, { dirty: true }] } });
  if (!rows.length) return;
  const keys = rows.map(r => r.demoKey);
  const [demos, frozen, rebooked] = await Promise.all([
    scheduledDemos(now),
    prisma.booking.findMany({
      where: { id: { in: keys.filter(k => k.startsWith("booking:")).map(k => k.slice(8)) },
        OR: [{ supersededAt: { not: null } }, { demo: { status: { in: ["showed", "rescheduled"] } } }] },
      select: { id: true },
    }),
    prisma.demoCoordinatorItem.findMany({
      where: { kind: "reschedule", sourceKey: { in: keys }, rebookedAt: { not: null } },
      select: { sourceKey: true, rebookedAt: true },
    }),
  ]);
  const resolved = new Set(frozen.map(b => "booking:" + b.id));
  const wanted = wantedEmails(rows, demos, now, resolved);
  const started = Date.now();
  for (const row of rows) {
    if (Date.now() - started > 20000) break;
    const id = row.conversationId;
    const keep = wanted.has(id) && !rebooked.some(r => r.sourceKey === row.demoKey && r.rebookedAt! > row.receivedAt);
    if (keep === row.labeled && !row.dirty) continue;
    if (!keep && !row.labeled) {
      // Give the booking sync time to catch up with a Calendly time change.
      if (row.noticeTime && +now - +row.receivedAt < 3600000) continue;
      await markEmailApplied(id, row.messageId, false);
      continue;
    }
    if (!keep && process.env.MISSIVE_DEMO_EMAIL_CLEANUP !== "true") {
      console.info("would unlabel demo email", { conversationId: id, reason: row.reason });
      continue;
    }
    let remove: string[] | undefined;
    if (!keep) {
      const actual = await getSharedLabelIds(id);
      if (!actual) continue;
      remove = removableEmailLabels(actual);
    }
    if (keep || remove?.length) {
      const [result] = await setConversationLabelsBatch([{ id, addSharedLabels: keep ? emailLabelsFor(row, now) : undefined, removeSharedLabels: remove }]);
      if (!result?.ok) continue;
    }
    await markEmailApplied(id, row.messageId, keep);
  }
}
