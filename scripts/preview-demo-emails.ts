// Read-only inventory of existing Demo Emails labels. No mutation or AI path.
// Usage: npx tsx scripts/preview-demo-emails.ts [--before-migration]
import { prisma } from "../src/lib/db";
import { getConversationMessages } from "../src/lib/missive";
import { decideEmailFilter, isInternalTeamEmail, parseIncomingEmailPayload } from "../src/lib/demo-coordinator/email-filter";
import { enrichEmailFromMissive, prodEmailFilterLookups } from "../src/lib/demo-coordinator/email-filter-prod";
import { isCurrentCoordinatorDay } from "../src/lib/demo-coordinator/et-days";
import { needsChange, emailRecord, removableEmailLabels, wantedEmails } from "../src/lib/demo-coordinator/email-lifecycle";
import type { MissiveDemoEmail } from "@prisma/client";

interface Conversation {
  id: string;
  last_activity_at: number;
  shared_labels: { id: string }[];
}

async function inventory() {
  const token = process.env.MISSIVE_API_TOKEN;
  const label = process.env.MISSIVE_LABEL_MIA_DEMO_EMAIL_ID;
  if (!token || !label) throw Error("Missing Missive token or Demo Emails label");
  const query = new URLSearchParams({ shared_label: label, limit: "50" });
  const conversations = new Map<string, Conversation>();
  for (;;) {
    const res = await fetch("https://public.missiveapp.com/v1/conversations?" + query, {
      headers: { Authorization: "Bearer " + token },
    });
    if (!res.ok) throw Error("Missive inventory failed: " + res.status);
    const page = (await res.json()).conversations as Conversation[];
    for (const c of page) if (c.shared_labels.some(l => l.id === label)) conversations.set(c.id, c);
    if (page.length < 50) break;
    const until = String(page[page.length - 1].last_activity_at);
    if (query.get("until") === until) throw Error("Missive pagination stopped");
    query.set("until", until);
  }
  return conversations;
}

async function main() {
  const now = new Date();
  const lookups = prodEmailFilterLookups(process.argv.includes("--before-migration"));
  const demos = await lookups.findBookedProspects(now);
  const existing = await inventory();
  const candidates: MissiveDemoEmail[] = [];
  const plan = new Map<string, { action: string; reason: string }>();
  for (const [id] of existing) {
    plan.set(id, { action: "review", reason: "lookup_failure" });
    try {
      const messages = await getConversationMessages(id);
      const m = messages.find(m => m.type === "email" && m.sender && !isInternalTeamEmail(m.sender));
      const raw = m?.id && parseIncomingEmailPayload({ conversation: { id }, latest_message: { id: m.id } });
      plan.set(id, { action: "review", reason: "incomplete_history" });
      if (!raw || messages.some(m => m.type !== "email")) continue;
      const email = await enrichEmailFromMissive(raw);
      if (!email.fromEmail || !email.receivedAt) continue;
      const decision = await decideEmailFilter(email, { ...lookups, findBookedProspects: async () => demos }, { now });
      const row = emailRecord(email, decision, now);
      if (row) candidates.push(row);
      else {
        const review = /failed|missing|no_unique_demo|not_closer_inbox|inactive_notice/.test(decision.reason)
          || /\b(?:cancel\w*|declin\w*|reschedul\w*|proposed new time)\b/i.test(email.subject + " " + email.preview);
        plan.set(id, { action: review ? "review" : "remove", reason: decision.reason });
      }
    } catch {
      // Leave the conversation for review on a failed read.
    }
  }
  const wanted = wantedEmails(candidates, demos, now);
  for (const row of candidates) {
    const action = wanted.has(row.conversationId) ? (needsChange(row.kind) ? "action" : "reference") : "remove";
    const reason = isCurrentCoordinatorDay(row.receivedAt, now) ? row.reason : "prior_day";
    plan.set(row.conversationId, { action, reason });
  }
  const totals: Record<string, number> = {};
  for (const [id, { action, reason }] of plan) {
    totals[action] = (totals[action] || 0) + 1;
    const labels = existing.get(id)!.shared_labels.map(l => l.id);
    const removable = removableEmailLabels(labels);
    const wouldRemove = action === "remove" ? removable : action === "reference"
      ? removable.filter(l => l === process.env.MISSIVE_LABEL_MIA_INBOX_ID) : [];
    console.log(JSON.stringify({ id, action, reason, wouldRemove }));
  }
  console.log(JSON.stringify({ dryRun: true, at: now, count: plan.size, totals }));
}

main().catch(err => { console.error(err.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
