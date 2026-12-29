// Mia demo-only email filter. Pure decision pipeline plus a thin orchestrator
// with injected lookups. Fail-safe: existing clients are never routed; unknown
// errors skip routing rather than guessing. Live mode is label-only: matched
// demo mail gets the Demo Emails shared label; rejected mail is logged and
// left untouched. This webhook never closes or archives a conversation.

import { normalizeEmailLower, normalizePhone10 } from "./keys";
import { isNonDemoMeetingText } from "./live-demos";
import { parseInternalGroups } from "@/lib/confirmations/internal-group";
import { uniqueLabelIds } from "./missive-labels";
import { isClearlyAboutDemo, isGhlSender, isPromoEmail } from "./promo-filter";

export const CLOSER_INBOXES = [
  "colin@grsfd.co",
  "matthew@grsfd.co",
  "colin@grassfed.tech",
  "admin@grassfed.tech",
] as const;

export const INTERNAL_DOMAINS = ["grsfd.co", "grassfed.tech", "grsfd.ai"] as const;

/** Closer / Grassfed line numbers that must never match a prospect by phone. */
export const BUILTIN_INTERNAL_PHONES = ["7742758299"] as const;

export const EMAIL_FILTER_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";

export type EmailFilterAction = "route_to_mia" | "exclude_client" | "skip_noise" | "skip" | "dry_run";

export interface IncomingEmail {
  conversationId: string | null;
  messageId: string | null;
  fromEmail: string | null;
  fromName: string | null;
  toEmails: string[];
  ccEmails: string[];
  subject: string;
  preview: string;
  body: string;
  headers: Record<string, string>;
  conversationSubject?: string | null;
  messageType?: string | null;
  accountId?: string | null;
  /** Mailbox address when the Missive account object includes one (BCC/alias). */
  accountEmail?: string | null;
  accountType?: string | null;
  references?: string[];
  externalId?: string | null;
  ruleType?: string | null;
}

export interface BookedProspect {
  name: string;
  email: string | null;
  phone: string | null;
  title?: string | null;
  eventType?: string | null;
}

export interface ClientRecord {
  email: string | null;
  name: string | null;
  reason: string;
}

export interface EmailFilterLookups {
  findClientByEmail(email: string): Promise<ClientRecord | null>;
  findClientByName(name: string): Promise<ClientRecord | null>;
  findBookedProspects(now: Date): Promise<BookedProspect[]>;
  /** True when an earlier message in this thread went to the promo address. */
  isPromoThread?(conversationId: string): Promise<boolean>;
}

export interface EmailFilterDecision {
  action: EmailFilterAction;
  reason: string;
  matchedProspect?: string | null;
  usedAi?: boolean;
}

export type EmailFilterEnv = { [key: string]: string | undefined };

const CLIENT_PATTERNS =
  /\b(invoice|billing|stripe|quickbooks|receipt|onboarding|campaign (is )?live|your campaign|account manager|intercom|subscription|paused account|paused campaigns?|your listings? (are|is) live|card on file|grassfedlite|email campaigns?|last campaigns?|bright mls|mls)\b/i;

const NOISE_FROM =
  /\b(indeed|upwork|linkedin|stripe\.com|quickbooks|intuit|fireflies\.ai|trellus\.ai|trellusai\.com|zapmail-mailers\.com|godaddy\.com|spotlightpixel\.com|noreply|no-reply|donotreply|do-not-reply|mailer-daemon|notifications?@)\b/i;

const NOISE_SUBJECT =
  /\b(invoice|receipt|payment received|your (stripe|quickbooks)|job alert|new applicant|newsletter|unsubscribe)\b/i;

const HIRING_OR_OPS_PATTERNS =
  /\b(sdrs?|sales development(?: representative)?|setter(?:s)?\s+(?:hiring|interview|application|recruit\w*)|account executive(?:s)?\s+(?:hiring|interview|application)|ae hiring|hiring|recruit(?:ing|ment)?|job applications?|new applications?|interviews?|group interviews?|docusign|exhibit\s*b|contractors?(?:\s+agreements?)?|contract negotiation|bank details?(?:\s+adjustment)?|payroll|w-?9|payouts?|stripe payout|farm mls-active scrub|paused campaigns?|weekly error digest|usage recap|new sub-account user added)\b/i;

/** Unsolicited freelance / developer / agency senders. Checked only after a booked-prospect miss. */
const COLD_PITCH_FROM =
  /\b(freelancer|freelancers|portfolio|upwork|fiverr|contra\.com|toptal)\b/i;

const COLD_PITCH_OFFER =
  /\b((?:demo|loom)\s+videos?|engineering services|software development services|node(?:\.js)?\s*\/\s*kafka|kafka pipeline|campaign builds?)\b/i;

const CALENDLY_FROM = /calendly\.com$/i;

const GOOGLE_CALENDAR_FROM = "calendar-notification@google.com";

/** Subject-line RSVP prefixes only. A sentence that merely says "accepted" is not one. */
const ROUTINE_CALENDAR_SUBJECT =
  /^(?:accepted\s*:|new event\s*:|demo booked!?\b|action items\b|reconfirmed\b)/i;

const ACTIONABLE_CALENDAR_SUBJECT =
  /^(?:declined\s*:|cancell?ed\s*:|updated(?:\s+invitation)?\s*:|tentative\s*:)/i;

function stripReplyPrefixes(subject: string): string {
  let line = subject.trim();
  for (let i = 0; i < 5; i++) {
    const next = line.replace(/^(?:re|fw|fwd)\s*:\s*/i, "");
    if (next === line) break;
    line = next.trim();
  }
  return line;
}

function noticeSubject(email: IncomingEmail): string {
  return stripReplyPrefixes(email.subject || "");
}

const EMAIL_MESSAGE_TYPES = new Set(["email", "custom_email"]);

export function emailFilterEnabled(env: EmailFilterEnv = process.env): boolean {
  return env.MISSIVE_EMAIL_FILTER_ENABLED === "true";
}

export function emailFilterUsesAnthropic(key: string, env: EmailFilterEnv = process.env): boolean {
  if (key.startsWith("sk-ant-")) return true;
  return !!env.ANTHROPIC_API_KEY && key === env.ANTHROPIC_API_KEY;
}

export function emailFilterAiKey(env: EmailFilterEnv = process.env): string | null {
  return (
    env.MISSIVE_EMAIL_FILTER_AI_API_KEY ||
    env.ANTHROPIC_API_KEY ||
    env.OPENAI_API_KEY ||
    null
  );
}

export function isCloserInbox(email: string | null | undefined): boolean {
  const normalized = normalizeEmailLower(email);
  return !!normalized && (CLOSER_INBOXES as readonly string[]).includes(normalized);
}

function headerAddresses(email: IncomingEmail): string[] {
  const names = ["delivered-to", "x-original-to", "envelope-to", "x-forwarded-to"];
  const out: string[] = [];
  for (const name of names) {
    const value = headerValue(email.headers, name);
    if (!value) continue;
    for (const part of value.split(",")) {
      const normalized = normalizeEmailLower(part);
      if (normalized) out.push(normalized);
    }
  }
  return out;
}

function configuredCloserAccountIds(env: EmailFilterEnv): Set<string> {
  return new Set(
    (env.MISSIVE_CLOSER_ACCOUNT_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function hitsCloserInbox(
  email: IncomingEmail,
  env: EmailFilterEnv = process.env
): boolean {
  const recipients = [...email.toEmails, ...email.ccEmails, ...headerAddresses(email)];
  if (recipients.some((addr) => isCloserInbox(addr))) return true;
  if (isCloserInbox(email.accountEmail) || isCloserInbox(email.accountId)) return true;
  if (email.accountId && configuredCloserAccountIds(env).has(email.accountId)) return true;
  // Empty recipients: the Missive rule is already scoped to the closer inboxes.
  if (email.toEmails.length === 0 && email.ccEmails.length === 0) return true;
  return false;
}

export function isInternalTeamEmail(email: string | null | undefined): boolean {
  const normalized = normalizeEmailLower(email);
  if (!normalized) return false;
  const domain = normalized.split("@")[1] || "";
  return (INTERNAL_DOMAINS as readonly string[]).includes(domain);
}

export function headerValue(headers: Record<string, string>, name: string): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

export function isCalendarOrCalendlySender(email: IncomingEmail): boolean {
  const from = normalizeEmailLower(email.fromEmail);
  if (!from) return false;
  if (from === GOOGLE_CALENDAR_FROM) return true;
  return CALENDLY_FROM.test(from.split("@")[1] || "");
}

export function isAutomatedMarketingSender(email: IncomingEmail): boolean {
  if (isCalendarOrCalendlySender(email)) return true;
  const from = `${email.fromEmail || ""} ${email.fromName || ""}`;
  if (NOISE_FROM.test(from) || NOISE_SUBJECT.test(email.subject)) return true;
  if (headerValue(email.headers, "list-unsubscribe")) return true;
  const precedence = (headerValue(email.headers, "precedence") || "").toLowerCase();
  if (precedence === "bulk" || precedence === "list" || precedence === "junk") return true;
  return false;
}

export function isAutomatedNoise(email: IncomingEmail): boolean {
  if (isCalendarOrCalendlySender(email)) return false;
  if (isAutomatedMarketingSender(email)) return true;
  if (isInternalTeamEmail(email.fromEmail)) return true;
  return false;
}

export function calendarNoticeText(email: IncomingEmail): string {
  return noticeSubject(email);
}

export function isRoutineCalendarNotice(email: IncomingEmail): boolean {
  if (isActionableCalendarNotice(email)) return false;
  return ROUTINE_CALENDAR_SUBJECT.test(noticeSubject(email));
}

export function isActionableCalendarNotice(email: IncomingEmail): boolean {
  return ACTIONABLE_CALENDAR_SUBJECT.test(noticeSubject(email));
}

export function looksLikeHiringOrOps(
  email: IncomingEmail,
  opts: { includeBody?: boolean } = {}
): boolean {
  const haystack = opts.includeBody
    ? `${email.subject}\n${email.preview}\n${email.body}\n${email.conversationSubject || ""}`
    : `${email.subject}\n${email.preview}\n${email.conversationSubject || ""}`;
  return HIRING_OR_OPS_PATTERNS.test(haystack);
}

/**
 * Cold freelance / developer / agency pitches. Callers must run this only
 * after booked-prospect matching so a real demo reply is never suppressed.
 */
export function looksLikeColdFreelancePitch(email: IncomingEmail): boolean {
  const from = `${email.fromEmail || ""} ${email.fromName || ""}`;
  const haystack = `${email.subject || ""}\n${email.preview || ""}\n${email.body || ""}\n${email.conversationSubject || ""}`;
  if (COLD_PITCH_FROM.test(from)) return true;
  return COLD_PITCH_OFFER.test(haystack);
}

export function internalPhoneSet(env: EmailFilterEnv = process.env): Set<string> {
  const set = new Set<string>(BUILTIN_INTERNAL_PHONES);
  const parsed = parseInternalGroups(env.SENDBLUE_INTERNAL_GROUPS);
  for (const group of parsed.groups) {
    for (const phone of group.phones) {
      const ten = normalizePhone10(phone);
      if (ten) set.add(ten);
    }
  }
  const line = normalizePhone10(env.SENDBLUE_LINE_NUMBER);
  if (line) set.add(line);
  return set;
}

export function isNonDemoBookedProspect(prospect: BookedProspect): boolean {
  const text = `${prospect.name || ""} ${prospect.title || ""} ${prospect.eventType || ""}`;
  if (isNonDemoMeetingText(text)) return true;
  return /\b(contractor|group interviews?|interviews?)\b/i.test(text);
}

export function extractPhones(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}/g;
  for (const match of text.match(re) || []) {
    const ten = normalizePhone10(match);
    if (ten) found.add(ten);
  }
  return [...found];
}

/** "Last, First" → "first last". Letters and spaces only. */
export function normalizePersonName(name: string | null | undefined): string {
  let s = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z,\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const comma = s.match(/^([a-z]+(?:\s+[a-z]+)*)\s*,\s*([a-z]+(?:\s+[a-z]+)*)$/);
  if (comma) s = `${comma[2]} ${comma[1]}`;
  return s.replace(/,/g, " ").replace(/\s+/g, " ").trim();
}

/** Exact and "Last, First" forms for client-name lookups. */
export function personNameLookupForms(name: string | null | undefined): string[] {
  const normalized = normalizePersonName(name);
  const parts = normalized.split(" ").filter(Boolean);
  if (parts.length < 2 || normalized.length < 5) return [];
  const first = parts[0];
  const last = parts.slice(1).join(" ");
  return [...new Set([normalized, `${last}, ${first}`])];
}

export function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizePersonName(a);
  const nb = normalizePersonName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pa = na.split(" ");
  const pb = nb.split(" ");
  if (pa.length >= 2 && pb.length >= 2) {
    return pa[0] === pb[0] && pa[pa.length - 1] === pb[pb.length - 1];
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function fullNameAppearsInText(name: string | null | undefined, text: string): boolean {
  const parts = normalizePersonName(name).split(" ").filter(Boolean);
  if (parts.length < 2) return false;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (first === last) return false;
  if (first.length <= 2 || last.length <= 2) return false;
  const firstRe = escapeRegExp(first);
  const lastRe = escapeRegExp(last);
  const adjacent = new RegExp(`\\b${firstRe}(?:\\s+\\w+)?\\s+${lastRe}\\b`, "i");
  const flipped = new RegExp(`\\b${lastRe}\\s*,\\s*${firstRe}\\b`, "i");
  return adjacent.test(text) || flipped.test(text);
}

function prospectPhonesInEmail(email: IncomingEmail, blocked: Set<string>): string[] {
  const haystack = `${email.subject}\n${email.preview}\n${email.body}`;
  return extractPhones(haystack).filter((ten) => !blocked.has(ten));
}

export function matchBookedProspectExact(
  email: IncomingEmail,
  prospects: BookedProspect[],
  env: EmailFilterEnv = process.env
): BookedProspect | null {
  const fromEmail = normalizeEmailLower(email.fromEmail);
  const haystack = `${email.subject}\n${email.preview}\n${email.body}`.toLowerCase();
  const blockedPhones = internalPhoneSet(env);
  const phones = prospectPhonesInEmail(email, blockedPhones);
  const calendly =
    isCalendarOrCalendlySender(email) && CALENDLY_FROM.test((email.fromEmail || "").split("@")[1] || "");

  for (const prospect of prospects) {
    if (isNonDemoBookedProspect(prospect)) continue;
    const prospectEmail = normalizeEmailLower(prospect.email);
    if (fromEmail && prospectEmail && fromEmail === prospectEmail) return prospect;
    if (calendly && prospectEmail && haystack.includes(prospectEmail)) return prospect;
    const ten = normalizePhone10(prospect.phone);
    if (ten && !blockedPhones.has(ten) && phones.includes(ten)) return prospect;
  }
  return null;
}

export function matchBookedProspectSoft(
  email: IncomingEmail,
  prospects: BookedProspect[]
): BookedProspect | null {
  // Automated and marketing senders never match a prospect by a name in the body.
  const allowBodyName = !isAutomatedMarketingSender(email) && !isInternalTeamEmail(email.fromEmail);
  const subjectPreview = `${email.subject}\n${email.preview}`;
  for (const prospect of prospects) {
    if (isNonDemoBookedProspect(prospect)) continue;
    if (namesMatch(email.fromName, prospect.name)) return prospect;
    if (isCalendarOrCalendlySender(email)) {
      if (fullNameAppearsInText(prospect.name, subjectPreview)) return prospect;
      continue;
    }
    if (!allowBodyName) continue;
    if (fullNameAppearsInText(prospect.name, `${subjectPreview}\n${email.body}`)) return prospect;
  }
  return null;
}

export function matchBookedProspect(
  email: IncomingEmail,
  prospects: BookedProspect[],
  env: EmailFilterEnv = process.env
): BookedProspect | null {
  return matchBookedProspectExact(email, prospects, env) || matchBookedProspectSoft(email, prospects);
}

export function looksLikeClientOps(email: IncomingEmail): boolean {
  const haystack = `${email.subject}\n${email.preview}\n${email.body}`;
  return CLIENT_PATTERNS.test(haystack);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

interface MissiveWebhookAddress {
  name?: string | null;
  address?: string | null;
  id?: string | null;
}

interface MissiveWebhookMessage {
  id?: string;
  subject?: string;
  preview?: string;
  body?: string;
  type?: string;
  account?: string | { id?: string; type?: string } | null;
  account_type?: string | null;
  external_id?: string | null;
  references?: unknown;
  from_field?: MissiveWebhookAddress;
  to_fields?: Array<MissiveWebhookAddress>;
  cc_fields?: Array<MissiveWebhookAddress>;
  headers?: Record<string, string> | Array<{ name?: string; value?: string }>;
}

interface MissiveWebhookConversation {
  id?: string;
  subject?: string | null;
  latest_message_subject?: string | null;
  account?: string | null;
  account_type?: string | null;
  authors?: Array<{ name?: string | null; address?: string | null }>;
  latest_message?: unknown;
}

interface MissiveWebhookRoot {
  rule?: { type?: string };
  conversation?: MissiveWebhookConversation;
  latest_message?: unknown;
  message?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Message objects, or a bare message-id string some Missive payloads send. */
function asWebhookMessage(value: unknown): MissiveWebhookMessage | null {
  if (typeof value === "string" && value.trim()) return { id: value.trim() };
  const rec = asRecord(value);
  return rec ? (rec as MissiveWebhookMessage) : null;
}

function collectAddresses(fields?: Array<MissiveWebhookAddress>): string[] {
  return (fields || [])
    .map((f) => normalizeEmailLower(f.address))
    .filter((v): v is string => !!v);
}

function parseHeaders(
  raw: MissiveWebhookMessage["headers"]
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const h of raw) {
      if (h?.name && typeof h.value === "string") headers[h.name] = h.value;
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  return headers;
}

/**
 * Non-PII snapshot of a webhook body for skip logs. Keys and booleans only —
 * never subjects, addresses, previews, or bodies.
 */
export function emailFilterPayloadDiagnostics(raw: unknown): {
  topLevelKeys: string[];
  ruleType: string | null;
  hasConversationId: boolean;
  hasLatestMessage: boolean;
  hasMessage: boolean;
  hasConversationLatestMessage: boolean;
} {
  const root = asRecord(raw);
  const conversation = asRecord(root?.conversation);
  const rule = asRecord(root?.rule);
  return {
    topLevelKeys: root ? Object.keys(root).sort() : [],
    ruleType: asString(rule?.type),
    hasConversationId: typeof conversation?.id === "string" && conversation.id.length > 0,
    hasLatestMessage: root ? "latest_message" in root && root.latest_message != null : false,
    hasMessage: root ? "message" in root && root.message != null : false,
    hasConversationLatestMessage: conversation
      ? "latest_message" in conversation && conversation.latest_message != null
      : false,
  };
}

function pickWebhookMessage(root: MissiveWebhookRoot): MissiveWebhookMessage | null {
  return (
    asWebhookMessage(root.latest_message) ||
    asWebhookMessage(root.message) ||
    asWebhookMessage(root.conversation?.latest_message) ||
    null
  );
}

function accountEmailOf(account: unknown): string | null {
  if (typeof account === "string") return normalizeEmailLower(account);
  const rec = asRecord(account);
  if (!rec) return null;
  for (const key of ["email", "address", "email_address"]) {
    const value = rec[key];
    if (typeof value === "string") {
      const email = normalizeEmailLower(value);
      if (email) return email;
    }
  }
  return null;
}

function emptyIncomingEmail(
  conversation: MissiveWebhookConversation | undefined,
  ruleType: string | null
): IncomingEmail {
  return {
    conversationId: typeof conversation?.id === "string" ? conversation.id : null,
    messageId: null,
    fromEmail: null,
    fromName: null,
    toEmails: [],
    ccEmails: [],
    subject: asString(conversation?.latest_message_subject) || "",
    preview: "",
    body: "",
    headers: {},
    conversationSubject: asString(conversation?.subject),
    messageType: null,
    accountId: asString(conversation?.account),
    accountEmail: accountEmailOf(conversation?.account),
    accountType: asString(conversation?.account_type),
    references: [],
    externalId: null,
    ruleType,
  };
}

export function parseIncomingEmailPayload(raw: unknown): IncomingEmail | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const root = rec as MissiveWebhookRoot;
  const conversation = asRecord(root.conversation)
    ? (root.conversation as MissiveWebhookConversation)
    : undefined;
  const conversationId = typeof conversation?.id === "string" ? conversation.id : null;
  const ruleType = asString(root.rule?.type);
  const msg = pickWebhookMessage(root);

  // Conversation-only payloads are valid: enrichEmailFromMissive fetches the
  // latest message so classification can still run.
  if (!msg) {
    if (!conversationId) return null;
    return emptyIncomingEmail(conversation, ruleType);
  }

  const accountObj = msg.account && typeof msg.account === "object" ? msg.account : null;
  const accountId =
    asString(typeof msg.account === "string" ? msg.account : accountObj?.id) ||
    asString(conversation?.account);
  const accountType =
    asString(msg.account_type) ||
    asString(accountObj?.type) ||
    asString(conversation?.account_type);

  return {
    conversationId,
    messageId: typeof msg.id === "string" ? msg.id : null,
    fromEmail: normalizeEmailLower(msg.from_field?.address),
    fromName: msg.from_field?.name?.trim() || null,
    toEmails: collectAddresses(msg.to_fields),
    ccEmails: collectAddresses(msg.cc_fields),
    subject:
      typeof msg.subject === "string" && msg.subject
        ? msg.subject
        : asString(conversation?.latest_message_subject) || "",
    preview: typeof msg.preview === "string" ? msg.preview : "",
    body: typeof msg.body === "string" ? msg.body : "",
    headers: parseHeaders(msg.headers),
    conversationSubject: asString(conversation?.subject),
    messageType: asString(msg.type),
    accountId,
    accountEmail: accountEmailOf(msg.account) || accountEmailOf(conversation?.account),
    accountType,
    references: asStringArray(msg.references),
    externalId: asString(msg.external_id),
    ruleType,
  };
}

export function isSendBlueOrCustomChannel(
  email: IncomingEmail,
  env: EmailFilterEnv = process.env
): boolean {
  const type = (email.messageType || "").toLowerCase();
  if (type && !EMAIL_MESSAGE_TYPES.has(type)) return true;
  const accountType = (email.accountType || "").toLowerCase();
  if (accountType && accountType !== "email") return true;
  const customId = env.MISSIVE_CUSTOM_CHANNEL_ID;
  if (customId && email.accountId && email.accountId === customId) return true;
  const refs = email.references || [];
  if (refs.some((r) => r.startsWith("sb-group:") || r.startsWith("sb-msg:"))) return true;
  const ext = email.externalId || "";
  if (ext.startsWith("sb-msg:") || ext.startsWith("sb-group:")) return true;
  const subject = `${email.conversationSubject || ""} ${email.subject || ""}`;
  if (/\bsendblue\b/i.test(subject) || /\bsb-group:/i.test(subject)) return true;
  if (email.ruleType && email.ruleType !== "incoming_email") return true;
  return false;
}

export function dryRunDisposition(
  decision: EmailFilterDecision
): "would_route" | "would_leave_open" {
  if (decision.action === "route_to_mia") return "would_route";
  return "would_leave_open";
}

export interface EmailFilterMutations {
  label(conversationId: string, labelIds: string[]): Promise<boolean>;
}

export interface ApplyEmailFilterResult {
  labeled: boolean;
  dryRun: boolean;
  disposition: "route_to_mia" | "leave_open" | "would_route" | "would_leave_open";
}

export async function applyEmailFilterMutations(opts: {
  live: boolean;
  decision: EmailFilterDecision;
  email: IncomingEmail;
  labelId?: string | null;
  labelIds?: Array<string | null | undefined>;
  env?: EmailFilterEnv;
  mutations: EmailFilterMutations;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}): Promise<ApplyEmailFilterResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((message, extra) => console.info(message, extra || {}));
  const conversationId = opts.email.conversationId;
  const skipChannel = isSendBlueOrCustomChannel(opts.email, env);

  if (!opts.live) {
    const disposition = skipChannel ? "would_leave_open" : dryRunDisposition(opts.decision);
    log("missive email filter dry-run", {
      disposition,
      reason: skipChannel ? "sendblue_or_custom_channel" : opts.decision.reason,
    });
    return { labeled: false, dryRun: true, disposition };
  }

  if (opts.decision.action === "route_to_mia" && !skipChannel) {
    let labeled = false;
    const labelIds = uniqueLabelIds([...(opts.labelIds ?? []), opts.labelId]);
    if (labelIds.length && conversationId) {
      labeled = await opts.mutations.label(conversationId, labelIds);
    }
    log("missive email filter labeled demo email", {
      reason: opts.decision.reason,
      labeled,
    });
    return { labeled, dryRun: false, disposition: "route_to_mia" };
  }

  log("missive email filter leave-open", {
    action: opts.decision.action,
    reason: skipChannel ? "sendblue_or_custom_channel" : opts.decision.reason,
  });
  return { labeled: false, dryRun: false, disposition: "leave_open" };
}

/**
 * Subject and preview only. Runs for every sender, before a booked-prospect
 * match can route the mail. Body and signature text is intentionally ignored
 * so "We're hiring!" under a real demo reply still reaches Mia.
 */
function subjectPreviewGate(email: IncomingEmail): EmailFilterDecision | null {
  const head = `${email.subject || ""}\n${email.preview || ""}`;
  if (looksLikeHiringOrOps(email, { includeBody: false })) {
    return { action: "skip_noise", reason: "hiring_or_ops" };
  }
  if (isNonDemoMeetingText(head)) {
    return { action: "skip_noise", reason: "calendly_non_demo" };
  }
  if (isRoutineCalendarNotice(email)) {
    return { action: "skip_noise", reason: "routine_calendar_notice" };
  }
  return null;
}

function calendarNoticeDecision(email: IncomingEmail): EmailFilterDecision | null {
  const gated = subjectPreviewGate(email);
  if (gated) return gated;
  // Non-actionable mail from Calendar/Calendly itself is still not a human reply.
  if (isCalendarOrCalendlySender(email) && !isActionableCalendarNotice(email)) {
    return { action: "skip_noise", reason: "routine_calendar_notice" };
  }
  return null;
}

interface DecideOpts {
  now?: Date;
  env?: EmailFilterEnv;
  classifyUnknown?: (email: IncomingEmail) => Promise<boolean | null>;
}

const PROMO_SKIP: EmailFilterDecision = { action: "skip_noise", reason: "promo_reply" };

function looksLikePromoEmail(email: IncomingEmail): boolean {
  return isPromoEmail({
    addresses: [...email.toEmails, ...email.ccEmails, ...headerAddresses(email)],
    subject: (email.subject || "") + "\n" + (email.conversationSubject || ""),
    text: (email.preview || "") + "\n" + (email.body || ""),
  });
}

/**
 * Promo replies stay out of Demos even when the sender has a booking. The one
 * exception is a booked prospect clearly writing about their own demo.
 */
export async function decideEmailFilter(
  email: IncomingEmail,
  lookups: EmailFilterLookups,
  opts: DecideOpts = {}
): Promise<EmailFilterDecision> {
  const decision = await decideBase(email, lookups, opts);
  if (decision.action !== "route_to_mia" || isCalendarOrCalendlySender(email)) return decision;
  if (isClearlyAboutDemo(email.body || email.preview)) return decision;
  // Later replies in a promo thread may drop the promo address and quoted copy.
  if (email.conversationId && email.references?.length && lookups.isPromoThread) {
    try {
      if (await lookups.isPromoThread(email.conversationId)) return PROMO_SKIP;
    } catch (err) {
      console.error(
        "missive email filter promo thread lookup failed:",
        err instanceof Error ? err.message : "error"
      );
    }
  }
  return decision;
}

async function decideBase(
  email: IncomingEmail,
  lookups: EmailFilterLookups,
  opts: DecideOpts
): Promise<EmailFilterDecision> {
  if (isSendBlueOrCustomChannel(email, opts.env ?? process.env)) {
    return { action: "skip", reason: "sendblue_or_custom_channel" };
  }

  if (!hitsCloserInbox(email, opts.env ?? process.env)) {
    return { action: "skip", reason: "not_closer_inbox" };
  }

  // Step 1 — existing client hard-exclusion (wins even on admin@).
  try {
    if (email.fromEmail) {
      const byEmail = await lookups.findClientByEmail(email.fromEmail);
      if (byEmail) {
        return { action: "exclude_client", reason: byEmail.reason || "existing_client_email" };
      }
    }
    if (email.fromName) {
      const byName = await lookups.findClientByName(email.fromName);
      if (byName) {
        return { action: "exclude_client", reason: byName.reason || "existing_client_name" };
      }
    }
  } catch (err) {
    console.error(
      "missive email filter client lookup failed:",
      err instanceof Error ? err.message : "error"
    );
    return { action: "exclude_client", reason: "client_lookup_failed" };
  }

  // Internal team mail and automated noise run before any prospect match.
  // Calendar and Calendly senders are whitelisted so declines still classify.
  if (isAutomatedNoise(email)) {
    return { action: "skip_noise", reason: "automated_noise" };
  }

  let prospects: BookedProspect[] = [];
  try {
    prospects = await lookups.findBookedProspects(opts.now ?? new Date());
  } catch (err) {
    console.error(
      "missive email filter booked prospect lookup failed:",
      err instanceof Error ? err.message : "error"
    );
    prospects = [];
  }

  const env = opts.env ?? process.env;
  // Prospect-sent "Accepted:" RSVPs and SDR subjects never become a booking match.
  const preMatch = subjectPreviewGate(email);
  if (preMatch) return preMatch;

  if (isGhlSender(email.fromEmail)) {
    return { action: "skip_noise", reason: "ghl_notification" };
  }
  if (!isCalendarOrCalendlySender(email) && looksLikePromoEmail(email)) {
    if (!isClearlyAboutDemo(email.body || email.preview)) return PROMO_SKIP;
    const booked = matchBookedProspect(email, prospects, env);
    if (!booked) return PROMO_SKIP;
    return {
      action: "route_to_mia",
      reason: "promo_reply_about_demo",
      matchedProspect: booked.name,
    };
  }

  const exact = matchBookedProspectExact(email, prospects, env);
  if (exact) {
    return {
      action: "route_to_mia",
      reason: "booked_prospect_match",
      matchedProspect: exact.name,
    };
  }

  // Calendar/Calendly notices are classified before hiring keywords in the
  // subject ("SDR", "training") can swallow a decline or a non-demo cancel.
  if (isCalendarOrCalendlySender(email)) {
    const blocked = calendarNoticeDecision(email);
    if (blocked) return blocked;
  }

  // Exact email/phone already returned. Remaining senders are unmatched, so
  // hiring language in the body counts. Subject and preview always count.
  if (looksLikeHiringOrOps(email, { includeBody: true })) {
    return { action: "skip_noise", reason: "hiring_or_ops" };
  }

  const soft = matchBookedProspectSoft(email, prospects);
  if (soft) {
    const blocked = calendarNoticeDecision(email);
    if (blocked) return blocked;
    return {
      action: "route_to_mia",
      reason: "booked_prospect_match",
      matchedProspect: soft.name,
    };
  }

  // Unmatched freelance / developer / agency pitches never reach AI fallback.
  if (looksLikeColdFreelancePitch(email)) {
    return { action: "skip_noise", reason: "cold_freelance_pitch" };
  }

  if (isCalendarOrCalendlySender(email)) {
    const blocked = calendarNoticeDecision(email);
    if (blocked) return blocked;
    if (isActionableCalendarNotice(email)) {
      return { action: "route_to_mia", reason: "calendly_demo_notification" };
    }
    return { action: "skip_noise", reason: "routine_calendar_notice" };
  }

  // Remaining human mail that looks like live-client ops (esp. admin@) is excluded
  // unless it already matched a booked prospect above.
  if (looksLikeClientOps(email)) {
    return { action: "exclude_client", reason: "client_ops_pattern" };
  }

  // Step 4 — optional AI triage for unknown human mail.
  if (opts.classifyUnknown) {
    try {
      const verdict = await opts.classifyUnknown(email);
      if (verdict === true) {
        return { action: "route_to_mia", reason: "ai_demo_prospect", usedAi: true };
      }
      if (verdict === false) {
        return { action: "skip", reason: "ai_not_demo", usedAi: true };
      }
      return { action: "skip", reason: "ai_inconclusive", usedAi: true };
    } catch (err) {
      console.error(
        "missive email filter ai triage failed:",
        err instanceof Error ? err.message : "error"
      );
      return { action: "skip", reason: "ai_failed", usedAi: true };
    }
  }

  return { action: "skip", reason: "unrecognized" };
}

export const AI_TRIAGE_TIMEOUT_MS = 4000;

export function buildAiTriagePrompt(email: IncomingEmail): string {
  return [
    "You classify inbound email for Grassfed, a real-estate marketing company.",
    "Answer JSON only: {\"route_to_mia\": true|false}.",
    "route_to_mia=true only if this could be a real estate agent / demo prospect writing about a call, reschedule, meeting link, listing, or Grassfed demo.",
    "route_to_mia=false if this is an EXISTING PAYING Grassfed client asking about their live campaigns, billing, onboarding, support, or account.",
    "route_to_mia=false if this is SDR / setter / AE hiring, a job application, interview, contractor agreement, DocuSign, payroll, bank details, payout, or an internal operational digest.",
    "route_to_mia=false if this is an unsolicited freelance, developer, or agency cold pitch (freelancer/portfolio senders, offering a demo video or Loom video of engineering work, Node/Kafka pipelines, campaign-build or enrichment services).",
    "route_to_mia=false if this is a reply to a Grassfed promotion or offer (for example the New Year's 2027 specials), unless it is clearly about a scheduled demo.",
    "If it is genuine demo doubt, bias toward route_to_mia=true.",
    `From: ${email.fromName || ""} <${email.fromEmail || ""}>`,
    `Subject: ${email.subject}`,
    `Preview: ${email.preview}`,
    `Body: ${(email.body || "").slice(0, 1500)}`,
  ].join("\n");
}

export function parseAiTriageResponse(text: string): boolean | null {
  const trimmed = text.trim();
  try {
    const jsonStart = trimmed.indexOf("{");
    const jsonEnd = trimmed.lastIndexOf("}");
    if (jsonStart >= 0 && jsonEnd > jsonStart) {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as {
        route_to_mia?: unknown;
      };
      if (typeof parsed.route_to_mia === "boolean") return parsed.route_to_mia;
    }
  } catch {
    // fall through
  }
  if (/\broute_to_mia\s*[:=]\s*true\b/i.test(trimmed)) return true;
  if (/\broute_to_mia\s*[:=]\s*false\b/i.test(trimmed)) return false;
  return null;
}
