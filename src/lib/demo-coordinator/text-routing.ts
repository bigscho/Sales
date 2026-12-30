import { contentHash } from "./text";
import { internalPhoneSet } from "./email-filter";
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
