import type { MissiveDemoEmail } from "@prisma/client";
import type { EmailFilterDecision, IncomingEmail } from "./email-filter";
import { activeDemo, type ScheduledDemo } from "./routing";
import { detectRescheduleIntent } from "./intent";
import { ownReplyText } from "./promo-filter";
import { isCurrentCoordinatorDay } from "./et-days";
import { demoEmailRouteLabelIds, type LabelEnv } from "./missive-labels";

export function needsChange(kind: string) {
  return kind === "request" || kind === "cancel";
}

// Booking and invite feeds can arrive out of order. Only retry potential
// scheduling mail and only inspect the sender's own words for human requests.
export function retryableEmail(email: IncomingEmail, decision: EmailFilterDecision) {
  if (decision.reason !== "no_unique_demo") return false;
  const own = ownReplyText(email.body || email.preview);
  const shortReply = /^(?:yes|sure|ok(?:ay)?|yep|no|that works)\b/i.test(own) &&
    (/^re:/i.test(email.subject) || !!email.references?.length);
  return shortReply || !!detectRescheduleIntent(own) ||
    /\b(?:invite|invitation|demo|reschedul\w*|declin\w*|cancel\w*|proposed new time|tentative\w*|appointment|call starting)\b/i.test(email.subject + " " + own) ||
    /^updated(?: invitation)?:/i.test(email.subject.trim());
}

// Demo Emails is a reference view. Only today's changes go to Demos.
export function emailLabelsFor(row: Pick<MissiveDemoEmail, "receivedAt" | "kind">, now: Date, env: LabelEnv = process.env) {
  if (!isCurrentCoordinatorDay(row.receivedAt, now) || row.kind === "rejected") return [];
  return demoEmailRouteLabelIds(env).filter(id => id !== env.MISSIVE_LABEL_MIA_INBOX_ID || needsChange(row.kind));
}

export function emailRecord(email: IncomingEmail, decision: EmailFilterDecision, now: Date, old?: MissiveDemoEmail | null): MissiveDemoEmail | null {
  const { conversationId, messageId } = email;
  const receivedAt = email.receivedAt ?? now;
  if (!conversationId || !messageId) return null;
  const { demo, kind } = decision;
  if (old) {
    if (old.messageId === messageId || old.receivedAt > receivedAt) return null;
    // Missive timestamps have one-second resolution. Prefer actionable mail on ties.
    if (+old.receivedAt === +receivedAt && (needsChange(old.kind) || !needsChange(kind || ""))) return null;
  }
  // Ordinary follow-ups cannot bump a request across midnight, or replace
  // its reason while it is still waiting for the next reconciliation.
  if (old && needsChange(old.kind) && (old.labeled || old.dirty) && !needsChange(kind || "")) return null;
  if (!demo || !kind) {
    // Never turn a transport/lookup failure or an out-of-scope webhook into a removal.
    if (!old || (!decision.reason.startsWith("existing_client_") && !["promo_reply", "hiring_or_ops", "client_ops_pattern", "not_demo_coordination",
      "ai_not_demo", "reconnect"].includes(decision.reason))) return null;
    return { ...old, receivedAt, messageId, kind: "rejected", reason: decision.reason, dirty: true };
  }
  return {
    conversationId, messageId, receivedAt, demoKey: demo.key, demoDate: demo.demoDate,
    kind,
    noticeTime: decision.noticeTime ?? null, reason: decision.reason,
    labeled: old?.labeled ?? false, dirty: true,
  };
}

export function wantedEmails(rows: MissiveDemoEmail[], demos: ScheduledDemo[], now: Date, resolved = new Set<string>()) {
  const current = new Map(demos.map(d => [d.key, d]));
  const wanted = new Set<string>();
  const notices = new Set<string>();
  const ordered = [...rows].sort((a, b) => +b.receivedAt - +a.receivedAt || a.conversationId.localeCompare(b.conversationId));
  for (const row of ordered) {
    if (!isCurrentCoordinatorDay(row.receivedAt, now)) continue;
    const demo = current.get(row.demoKey);
    if (row.kind === "rejected" || resolved.has(row.demoKey) || demo?.status === "showed" || demo?.status === "rescheduled") continue;
    const moved = demo && +demo.demoDate !== +row.demoDate;
    if (needsChange(row.kind)) {
      if (moved && !demo.openRequest) continue;
    } else {
      if (!demo || !activeDemo(demo, now)) continue;
      if (row.kind !== "reply") {
        if (demo.inviteAcceptedAt && demo.inviteAcceptedAt > row.receivedAt) continue;
        if (row.noticeTime ? +row.noticeTime !== +demo.demoDate : moved) continue;
      }
    }
    if (row.kind !== "reply" && row.kind !== "request") {
      // A routine time update cannot displace a still-unresolved decline.
      const key = row.demoKey + (row.kind === "cancel" ? ":cancel" : ":slot");
      if (notices.has(key)) continue;
      notices.add(key);
    }
    wanted.add(row.conversationId);
  }
  return wanted;
}

export function removableEmailLabels(actual: string[], env: LabelEnv = process.env, ownsParent = true) {
  const open = env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID;
  const keepParent = !ownsParent || !open || actual.includes(open);
  return demoEmailRouteLabelIds(env).filter(id => actual.includes(id) && (!keepParent || id !== env.MISSIVE_LABEL_MIA_INBOX_ID));
}
