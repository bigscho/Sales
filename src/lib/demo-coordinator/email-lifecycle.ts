import type { MissiveDemoEmail } from "@prisma/client";
import type { EmailFilterDecision, IncomingEmail } from "./email-filter";
import { activeDemo, type ScheduledDemo } from "./routing";
import { demoEmailRouteLabelIds, type LabelEnv } from "./missive-labels";

export function emailRecord(email: IncomingEmail, decision: EmailFilterDecision, now: Date, old?: MissiveDemoEmail | null): MissiveDemoEmail | null {
  const { conversationId, messageId } = email;
  const receivedAt = email.receivedAt ?? now;
  if (!conversationId || !messageId || (old && (old.messageId === messageId || old.receivedAt >= receivedAt))) return null;
  const { demo, kind } = decision;
  if (!demo || !kind) {
    // Never turn a transport/lookup failure or an out-of-scope webhook into a removal.
    if (!old || (!decision.reason.startsWith("existing_client_") && !["promo_reply", "hiring_or_ops", "client_ops_pattern", "not_demo_coordination",
      "ai_not_demo", "reconnect"].includes(decision.reason))) return null;
    if (old.kind === "cancel" || old.kind === "request") return null;
    return { ...old, receivedAt, messageId, kind: "rejected", reason: decision.reason, dirty: true };
  }
  return {
    conversationId, messageId, receivedAt, demoKey: demo.key, demoDate: demo.demoDate,
    kind: old?.demoKey === demo.key && old.kind === "request" && kind === "reply" ? "request" : kind,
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
    const demo = current.get(row.demoKey);
    if (row.kind === "rejected" || resolved.has(row.demoKey) || demo?.status === "showed" || demo?.status === "rescheduled") continue;
    const moved = demo && +demo.demoDate !== +row.demoDate;
    if (row.kind === "request" || row.kind === "cancel") {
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

export function removableEmailLabels(actual: string[], env: LabelEnv = process.env) {
  const keepParent = [env.MISSIVE_LABEL_TODAYS_DEMOS_ID, env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID,
    env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID].some(id => !id || actual.includes(id));
  return demoEmailRouteLabelIds(env).filter(id => actual.includes(id) && (!keepParent || id !== env.MISSIVE_LABEL_MIA_INBOX_ID));
}
