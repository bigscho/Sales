import { isCurrentCoordinatorDay } from "./et-days";
import { contentHash } from "./text";
import { internalGroupConfigFromEnv, normalizeHandle } from "@/lib/confirmations/internal-group";
import { internalPhoneSet, isInternalTeamEmail } from "./email-filter";
import { isGrassfedTeamPhone } from "./team-phones";
import { normalizePhone10 } from "./keys";
import { chooseDemo, demoRelevance, type ScheduledDemo } from "./routing";
import type { CatchupMessage } from "./bridge-catchup";

export interface DirectRoute { phone: string; line: string }

export function directGroupId(line: string, phone: string) {
  return "dm:" + contentHash(line + ":" + phone);
}

// Only use the authenticated SendBlue history for direct destinations. A
// public webhook payload must never be allowed to choose a reply number.
export function prepareHistory(messages: CatchupMessage[]) {
  const direct = new Map<string, DirectRoute>();
  const history: CatchupMessage[] = [];
  const blocked = internalPhoneSet();
  for (const m of messages) {
    if (m.group_id != null && m.group_id !== "") {
      if (typeof m.group_id === "string" && m.group_id.trim() === m.group_id &&
        !m.group_id.startsWith("dm:") && (!m.message_type || m.message_type === "group")) history.push(m);
      continue;
    }
    // A malformed group event must never become a one-to-one destination.
    if (m.message_type && m.message_type !== "message") continue;
    if (m.is_outbound !== true && m.is_outbound !== false) continue;
    const phone = String(m.is_outbound ? m.to_number || m.number : m.from_number || m.number);
    const line = String((m.is_outbound ? m.from_number : m.to_number) || m.sendblue_number);
    if (m.sendblue_number && m.sendblue_number !== line) continue;
    if (m.number && m.number !== phone) continue;
    if (!/^\+1\d{10}$/.test(phone) || !/^\+1\d{10}$/.test(line) || phone === line ||
      isGrassfedTeamPhone(phone) || blocked.has(phone.slice(-10))) continue;
    if (m.participants && (!Array.isArray(m.participants) || m.participants.some(p => ![phone, line].includes(String(p))))) continue;
    const id = directGroupId(line, phone);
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

function teamSender(message: CatchupMessage) {
  const sender = normalizeHandle(message.from_number || message.number);
  return !!sender && (isGrassfedTeamPhone(sender) || isInternalTeamEmail(sender) ||
    internalGroupConfigFromEnv().groups.some(g => g.phones.some(p => normalizeHandle(p) === sender)));
}

// Only a preceding team message in this conversation can establish context.
// A later prospect response consumes that question. Never carry yesterday's
// prompt into a new Eastern workday or infer intent from a failed send.
export function previousTeamText(history: CatchupMessage[], current: CatchupMessage, now: Date) {
  const sent = current.date_sent ? new Date(current.date_sent) : now;
  if (!current.group_id || !isCurrentCoordinatorDay(sent, now)) return "";
  let previous: CatchupMessage | undefined;
  let last = -Infinity;
  for (const m of history) {
    if (m.group_id !== current.group_id || !m.date_sent || m.is_reaction || m.status === "ERROR" || m.status === "FAILED") continue;
    const at = Date.parse(m.date_sent);
    if (!(last < at && at < +sent) || !isCurrentCoordinatorDay(new Date(at), now)) continue;
    last = at;
    previous = m;
  }
  return previous && (previous.is_outbound || teamSender(previous)) && typeof previous.content === "string" ? previous.content : "";
}

export function textRoute(demo: ScheduledDemo, message: CatchupMessage, now: Date, previous?: string): TextRoute | null {
  const reason = textReason(demo, message, now, previous);
  if (!reason) return null;
  if (message.is_outbound) return "context";
  if (message.group_id?.startsWith("dm:")) return reason;

  const sender = normalizeHandle(message.from_number || message.number);
  if (teamSender(message)) return "context";
  if (sender && (sender === normalizeHandle(demo.phone) || sender === normalizeHandle(demo.email))) return reason;

  // An unrecognized member giving the prospect instructions can mention
  // cancellation in the handoff. Keep actual requests from alternate handles.
  const text = String(message.content || "");
  if (/\b(?:if you (?:ever )?(?:need|want|have) to (?:cancel|reschedule)|introduc(?:e|ing) you to|your (?:demo|call) is (?:booked|scheduled|set))\b/i.test(text)) return "context";
  return reason;
}
