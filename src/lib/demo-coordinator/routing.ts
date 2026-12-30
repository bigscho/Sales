import { detectRescheduleIntent } from "./intent";
import { isClearlyAboutDemo, isPromoText, ownReplyText } from "./promo-filter";
import { normalizeEmailLower, normalizePhone10 } from "./keys";

export interface ScheduledDemo {
  key: string;
  name: string;
  email: string | null;
  phone: string | null;
  demoDate: Date;
  status: string;
  openRequest: boolean;
  inviteAcceptedAt?: Date | null;
  groupId?: string | null;
  closerName?: string | null;
}

export const HOUR = 3600000;

export function activeDemo(d: ScheduledDemo, now: Date) {
  return d.status === "pending" && d.demoDate.getTime() >= now.getTime() - 2 * HOUR;
}

// Prefer a live slot to an old cancellation. A name shared by different
// invitees is insufficient evidence, even when only one is still pending.
export function chooseDemo(matches: ScheduledDemo[], now: Date): ScheduledDemo | null {
  if (!matches.length) return null;
  const first = matches[0];
  if (matches.some(m => m.key !== first.key &&
    !(first.email && normalizeEmailLower(first.email) === normalizeEmailLower(m.email)) &&
    !(normalizePhone10(first.phone) && normalizePhone10(first.phone) === normalizePhone10(m.phone)))) return null;
  const rank = (d: ScheduledDemo) => activeDemo(d, now) ? 0 : d.openRequest ? 1 : 2;
  return [...matches].sort((a, b) => rank(a) - rank(b) ||
    Math.abs(+a.demoDate - +now) - Math.abs(+b.demoDate - +now))[0];
}

const scheduling = /\b(?:reschedul\w*|rebook\w*|cancel(?:led|ed)?|still on|still meet|confirm(?:ed|ing)?|accepted (?:the |your )?invite|(?:move|push|change) (?:us|it|this|to)|can(?:not|'t) (?:do|attend|join)|won't (?:work|make|be able)|not (?:going|gonna) to (?:make|be able)|(?:join|send|find|sent|where).{0,36}\blink|waiting (?:room|for you)|jumping on|see you (?:then|at|tomorrow)|talk (?:then|at)|what time|time zone|different time|another time|(?:\d{1,2}(?::\d\d)?\s?(?:[ap]\.?m\.?|[ecmp][sd]t))|(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday).{0,16}(?:work|instead|better)|(?:won't|can't).{0,25}(?:zoom|meet|make))\b/i;
const coordination = /\b(?:demo|appointment|appt|zoom|meeting|invitation|invite|call starting|consultation|(?:today's|tomorrow's|our|your|my) call|reschedule|available times|what time|time works|listing(?:s)?|zip codes?|property count)\b/i;
const negative = /\b(?:reconnect|recap|after (?:the|our) demo|audit estimate|promo(?:tion)?s?|special offers?|unsubscribe|stop (?:the |my )?campaign|(?:pause|cancel|stop) (?:my |all |the )?(?:service|subscription|account|plan|membership|campaigns?)|billing|invoice|onboarding|support ticket|refund|live campaigns?|technical audit|developer|engineering role|job application)\b/i;
const attendanceProblem = /\b(?:ill|sick|flu|emergency|can.t commit|not interested|running (?:behind|late)|won.t be (?:in|there)|conflict|need to move|on another call|can.t get (?:on|in)|need (?:a|the) link)\b/i;
const timeReply = /\b(?:\d{1,2}:\d{2}|morning|afternoon|monday|tuesday|wednesday|thursday|friday|after (?:next week|christmas|the holidays))\b/i;
const answer = /^(?:(?:yes|yeah|ok(?:ay)?|sure|yep|no|nope|agreed|works|absolutely|perfect|confirmed|accepted|sounds good|that works|good to go|i can|i will|i'll be there|good for me|after next week|not interested)\b|👍)/i;

export function promoContext(text: string) {
  return isPromoText(text) || /\b(?:grassfed 2027|promo(?:tion)?s?)\b|^2027\b/i.test(text.trim());
}

export type Relevance = "request" | "reply" | "unrelated" | "uncertain";
export function demoRelevance(input: {
  demo: ScheduledDemo;
  now: Date;
  text: string;
  subject?: string;
  previous?: string;
  promo?: boolean;
  channel: "email" | "group" | "direct";
  media?: boolean;
}): Relevance {
  const { demo, now, channel } = input;
  const subject = input.subject || "";
  const body = ownReplyText(input.text);
  const previous = ownReplyText(input.previous || "");
  const explicit = isClearlyAboutDemo(body);
  if (demo.status === "showed" || demo.status === "rescheduled") return "unrelated";
  if (/\b(?:reconnect|recap)\b/i.test(subject) || negative.test(body) && !explicit) return "unrelated";
  if ((input.promo || promoContext(subject) || promoContext(body) || promoContext(previous)) && !explicit) return "unrelated";
  const context = coordination.test(subject) || coordination.test(previous) || scheduling.test(previous);
  const request = detectRescheduleIntent(body);
  const linkedReply = context && (answer.test(body) || scheduling.test(body));
  // A new choice of slot needs action. An RSVP to the booked time does not.
  const changingTime = /\b(?:reschedul(?:e|ing)|rebook|move (?:it|this|the|our|your)|another time|different time|instead)\b/i;
  const changeAnswer = (changingTime.test(previous) || changingTime.test(subject)) &&
    (answer.test(body) || timeReply.test(body) || scheduling.test(body)) &&
    !/\b(?:see you|no need to|already (?:rescheduled|rebooked)|confirmed|all set)\b/i.test(body);
  if (!activeDemo(demo, now) && !demo.openRequest) {
    return (request && (explicit || context || channel !== "email")) || changeAnswer
      ? "request" : "unrelated";
  }
  if (request || changeAnswer) return "request";
  if ((demo.openRequest || context || channel === "group") && timeReply.test(body)) return "reply";
  if (attendanceProblem.test(body) && (context || channel !== "email")) return "reply";
  if (explicit || scheduling.test(body) || linkedReply) return "reply";
  if (channel !== "email" && (input.media || /\b(?:listing|zip code|property count|other addresses|clients|not interested)\b|\b\d{5}\b|\b\d+ .+ (?:st|street|dr|drive|rd|road|lane|ln|ave)\b/i.test(body))) return "reply";
  if (answer.test(body) && (demo.openRequest || channel === "group")) return "reply";
  if ((context || demo.openRequest) && /\b(?:works?|morning|afternoon|monday|tuesday|wednesday|thursday|friday|link|invite|time|demo|address|join|meeting|zoom|phone|listing|video|consultation)\b/i.test(body)) return "reply";
  if (/\b(?:until|before|during|for) (?:I have )?(?:my|our|the) (?:phone |scheduled )?(?:consultation|demo|appointment)\b/i.test(body)) return "reply";
  if (channel !== "email" && /\b(?:appointment|meeting)\b/i.test(body) && /\b(?:delay|late|longer|unable|can't|don't think)\b/i.test(body)) return "reply";
  if (coordination.test(body) || (channel === "email" && body.length > 12 && !negative.test(subject))) return "uncertain";
  return "unrelated";
}
