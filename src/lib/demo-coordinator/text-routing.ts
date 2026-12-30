import { contentHash } from "./text";
import { internalGroupConfigFromEnv, normalizeHandle } from "@/lib/confirmations/internal-group";
import { internalPhoneSet, isInternalTeamEmail } from "./email-filter";
import { isGrassfedTeamPhone } from "./team-phones";
import { normalizePhone10 } from "./keys";
import { chooseDemo, demoRelevance, type ScheduledDemo } from "./routing";
import type { CatchupMessage } from "./bridge-catchup";

export interface DirectRoute { phone: string; line: string }

// Only use the authenticated SendBlue history for direct destinations. A
// public webhook payload must never be allowed to choose a reply number.
export function prepareHistory(messages: CatchupMessage[]) {
  const direct = new Map<string, DirectRoute>();
  const history: CatchupMessage[] = [];
  const blocked = internalPhoneSet();
  for (const m of messages) {
    if (m.group_id) {
      if (!m.group_id.startsWith("dm:")) history.push(m);
      continue;
    }
    if (m.is_outbound !== true && m.is_outbound !== false) continue;
    const phone = String(m.is_outbound ? m.to_number || m.number : m.from_number || m.number);
    const line = String(m.is_outbound ? m.from_number : m.to_number);
    if (!/^\+1\d{10}$/.test(phone) || !/^\+1\d{10}$/.test(line) || phone === line ||
      isGrassfedTeamPhone(phone) || blocked.has(phone.slice(-10))) continue;
    if (m.participants?.some(p => ![phone, line].includes(String(p)))) continue;
    const id = "dm:" + contentHash(line + ":" + phone);
    direct.set(id, { phone, line });
    history.push({ ...m, group_id: id });
  }
  return { history, direct };
}

export function textDemo(demos: ScheduledDemo[], groupId: string, bookingId: string | null, phones: string[], now: Date) {
  const byPhone = demos.filter(d => phones.includes(normalizePhone10(d.phone) || ""));
  const linked = demos.filter(d => d.key === "booking:" + bookingId || d.groupId === groupId);
  return chooseDemo(byPhone.length ? byPhone : linked, now);
}

export function textReason(demo: ScheduledDemo, message: CatchupMessage, now: Date, previous?: string) {
  if (message.is_reaction || /^(Liked|Loved|Laughed at|Emphasized|Disliked|Questioned|Reacted .+ to) [“"]/i.test(String(message.content))) return null;
  const reason = demoRelevance({
    demo, now, text: String(message.content || ""), previous, media: !!message.media_url,
    channel: message.group_id?.startsWith("dm:") ? "direct" : "group",
  });
  return reason === "request" || reason === "reply" ? reason : null;
}

// SendBlue's direction is relative to the service line. A setter writing from
// their own phone is inbound, even in the first message of a prospect group.
export type TextRoute = "context" | "reply" | "request";

export function textRoute(demo: ScheduledDemo, message: CatchupMessage, now: Date, previous?: string): TextRoute | null {
  const reason = textReason(demo, message, now, previous);
  if (!reason) return null;
  if (message.is_outbound) return "context";
  if (message.group_id?.startsWith("dm:")) return reason;

  const sender = normalizeHandle(message.from_number || message.number);
  const knownTeam = sender && (isGrassfedTeamPhone(sender) || isInternalTeamEmail(sender) ||
    internalGroupConfigFromEnv().groups.some(g => g.phones.some(p => normalizeHandle(p) === sender)));
  if (knownTeam) return "context";
  if (sender && (sender === normalizeHandle(demo.phone) || sender === normalizeHandle(demo.email))) return reason;

  // An unrecognized member giving the prospect instructions can mention
  // cancellation in the handoff. Keep actual requests from alternate handles.
  const text = String(message.content || "");
  if (/\b(?:if you (?:ever )?(?:need|want|have) to (?:cancel|reschedule)|introduc(?:e|ing) you to|your (?:demo|call) is (?:booked|scheduled|set))\b/i.test(text)) return "context";
  return reason;
}
