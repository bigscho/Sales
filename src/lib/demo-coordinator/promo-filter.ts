// Keeps New Year's 2027 promo traffic out of Mia's Demos view in Missive.
// Many promo recipients had a demo in the last 14 days, so "sender has a
// booking" is not enough. Pure string logic, shared by the email filter and
// the SendBlue bridge.

/** Reply-To address used only by the NY2027 promo emails. */
export const PROMO_REPLY_ADDRESS = "colin+ny2027@grsfd.co";

const PROMO_SUBJECT = /\byour\s+grassfed\s+2027\b/i;
/** Every NY2027 email and text says "New Year's special" or "New Year specials". */
const PROMO_COPY = /\bnew\s+year(?:['’‘]|&\w+;|&#x?\w+;)?s?['’]?\s+specials?\b/i;
const PROMO_TEXT_EXTRA = /\bny2027\b|grsfd\.ai\/2027\b/i;
/** GHL (LeadConnector) sends its automation alerts from these domains. */
const GHL_SENDER = /[@.](?:msgsndr?[a-z]*|lcmsgsndr?[a-z]*|leadconnectorhq|gohighlevel)\.com$/i;

export function hasPromoAddress(addresses: Array<string | null | undefined>): boolean {
  return addresses.some((a) => !!a && a.toLowerCase().includes(PROMO_REPLY_ADDRESS));
}

export function isGhlSender(address: string | null | undefined): boolean {
  return !!address && GHL_SENDER.test(address.trim());
}

export function isPromoEmail(input: {
  addresses: Array<string | null | undefined>;
  subject: string;
  text: string;
}): boolean {
  return (
    hasPromoAddress(input.addresses) ||
    PROMO_SUBJECT.test(input.subject) ||
    PROMO_COPY.test(input.text)
  );
}

const QUOTE_STARTS: RegExp[] = [
  /\bOn\s[\s\S]{5,250}?\bwrote:/i,
  /-{2,}\s*Original message\s*-{2,}/i,
  /(?:^|\s)From:\s/i,
  /_{8,}/,
  /(?:^|\n)\s*>/,
  /\bSent from my\b/i,
  /\bGet Outlook for\b/i,
  /(?:^|\n)--\s*(?:\n|$)/,
];

/** Only what the sender wrote: no quoted promo copy, no CSS, no long signature. */
export function ownReplyText(body: string, limit = 400): string {
  let text = String(body ?? "")
    .replace(/[^{}\n]*\{[^{}]*:[^{}]*\}/g, " ")
    .replace(/[’‘]|&#8217;|&rsquo;|&#x2019;/gi, "'")
    .replace(/&#\d+;|&\w+;/g, " ");
  let cut = text.length;
  for (const re of QUOTE_STARTS) {
    const m = re.exec(text);
    if (m && m.index < cut) cut = m.index;
  }
  text = text.slice(0, cut);
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

const MEETING = "(?:demo|call|meeting|appt|appointment|zoom|google meet)";
const ABOUT_DEMO: RegExp[] = [
  /\bre-?schedul(?:e|ed|ing)\b/i,
  /\bpostpon(?:e|ed|ing)\b/i,
  new RegExp(String.raw`\b(?:change|move|push|cancel|confirm|missed|miss)\s+(?:back\s+)?(?:my|our|the|this|today's|tomorrow's)\s+(?:\w+\s+)?${MEETING}\b`, "i"),
  new RegExp(String.raw`\b(?:our|my)\s+(?:upcoming\s+|scheduled\s+)?${MEETING}\b`, "i"),
  new RegExp(String.raw`\b${MEETING}\s+(?:today|tomorrow|this (?:morning|afternoon)|at \d)`, "i"),
  new RegExp(String.raw`\b(?:today's|tomorrow's)\s+${MEETING}\b`, "i"),
  /\b(?:can't|cannot|won't be able to|not going to)\s+make\s+(?:it|the|our|my|today|tomorrow)\b/i,
  /\b(?:running|be)\s+(?:a\s+)?(?:few\s+|\d+\s+)?(?:min(?:ute)?s?\s+)?late\b/i,
  /\b(?:zoom|meeting|meet)\s+link\b/i,
  /\b(?:are we|we're|we are|is it|are you)\s+still\s+(?:on|meeting|good)\b/i,
];

/** True only when the sender's own words are clearly about their demo. */
export function isClearlyAboutDemo(body: string): boolean {
  const text = ownReplyText(body);
  return !!text && ABOUT_DEMO.some((re) => re.test(text));
}

/**
 * SendBlue: skip promo copy and promo alerts. Real demo chats are otherwise
 * left alone, because a bare "2027" or "yes" there may be about the demo.
 */
export function isPromoText(content: string): boolean {
  if (!content) return false;
  if (!PROMO_COPY.test(content) && !PROMO_TEXT_EXTRA.test(content)) return false;
  return !isClearlyAboutDemo(content);
}
