// Mia demo-only email filter. Pure decision pipeline plus a thin orchestrator
// with injected lookups. Fail-safe: existing clients are never routed; unknown
// errors skip routing rather than guessing. Auto-close is a separate live-mode
// mutation and fail-opens on DB/AI errors so a real demo prospect stays visible.

import { normalizeEmailLower, normalizePhone10 } from "./keys";
import { isNonDemoMeetingText } from "./live-demos";

export const CLOSER_INBOXES = [
  "colin@grsfd.co",
  "matthew@grsfd.co",
  "colin@grassfed.tech",
  "admin@grassfed.tech",
] as const;

export const INTERNAL_DOMAINS = ["grsfd.co", "grassfed.tech"] as const;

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
}

export interface EmailFilterDecision {
  action: EmailFilterAction;
  reason: string;
  matchedProspect?: string | null;
  usedAi?: boolean;
}

export type EmailFilterEnv = { [key: string]: string | undefined };

const CLIENT_PATTERNS =
  /\b(invoice|billing|stripe|quickbooks|receipt|onboarding|campaign (is )?live|your campaign|account manager|intercom|subscription|paused account|paused campaigns?|your listings? (are|is) live)\b/i;

const NOISE_FROM =
  /\b(indeed|upwork|linkedin|stripe\.com|quickbooks|intuit|noreply|no-reply|mailer-daemon|notifications?@)\b/i;

const NOISE_SUBJECT =
  /\b(invoice|receipt|payment received|your (stripe|quickbooks)|job alert|new applicant|newsletter|unsubscribe)\b/i;

const HIRING_OR_OPS_PATTERNS =
  /\b(sdrs?|sales development(?: representative)?|setter(?:s)?\s+(?:hiring|interview|application|recruit\w*)|account executive(?:s)?\s+(?:hiring|interview|application)|ae hiring|hiring|recruit(?:ing|ment)?|job applications?|new applications?|interviews?|group interviews?|docusign|exhibit\s*b|contractors?(?:\s+agreements?)?|contract negotiation|bank details?(?:\s+adjustment)?|payroll|w-?9|payouts?|stripe payout|farm mls-active scrub|paused campaigns?|weekly error digest|usage recap|new sub-account user added)\b/i;

const CALENDLY_FROM = /calendly\.com$/i;

const DEMO_HINT =
  /\b(demo|grassfed|reschedule|walkthrough|listing|showing|call with|zoom|meet)\b/i;

const EMAIL_MESSAGE_TYPES = new Set(["email", "custom_email"]);

const FAIL_OPEN_REASONS = new Set([
  "client_lookup_failed",
  "ai_failed",
  "ai_inconclusive",
  "unrecognized",
  "not_closer_inbox",
  "fail_safe",
]);

export function emailFilterEnabled(env: EmailFilterEnv = process.env): boolean {
  return env.MISSIVE_EMAIL_FILTER_ENABLED === "true";
}

/** Independent kill switch. Defaults on whenever the filter itself is live. */
export function emailFilterAutoCloseEnabled(env: EmailFilterEnv = process.env): boolean {
  if (!emailFilterEnabled(env)) return false;
  return env.MISSIVE_EMAIL_FILTER_AUTO_CLOSE !== "false";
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

export function hitsCloserInbox(email: IncomingEmail): boolean {
  const recipients = [...email.toEmails, ...email.ccEmails];
  if (recipients.length === 0) return true; // rule is already scoped to the 4 inboxes
  return recipients.some((addr) => isCloserInbox(addr));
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

export function isAutomatedNoise(email: IncomingEmail): boolean {
  const from = `${email.fromEmail || ""} ${email.fromName || ""}`;
  if (NOISE_FROM.test(from) || NOISE_SUBJECT.test(email.subject)) return true;
  if (headerValue(email.headers, "list-unsubscribe")) return true;
  const precedence = (headerValue(email.headers, "precedence") || "").toLowerCase();
  if (precedence === "bulk" || precedence === "list" || precedence === "junk") return true;
  if (isInternalTeamEmail(email.fromEmail)) return true;
  return false;
}

export function looksLikeHiringOrOps(email: IncomingEmail): boolean {
  const haystack = `${email.subject}\n${email.preview}\n${email.body}\n${email.conversationSubject || ""}`;
  return HIRING_OR_OPS_PATTERNS.test(haystack);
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

export function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = String(a ?? "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const nb = String(b ?? "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pa = na.split(" ");
  const pb = nb.split(" ");
  if (pa.length >= 2 && pb.length >= 2) {
    return pa[0] === pb[0] && pa[pa.length - 1] === pb[pb.length - 1];
  }
  return false;
}

export function fullNameAppearsInText(name: string | null | undefined, text: string): boolean {
  const normalized = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const parts = normalized.split(" ").filter(Boolean);
  if (parts.length < 2) return false;
  const hay = text.toLowerCase();
  return hay.includes(parts[0]) && hay.includes(parts[parts.length - 1]);
}

export function matchBookedProspect(
  email: IncomingEmail,
  prospects: BookedProspect[]
): BookedProspect | null {
  const fromEmail = normalizeEmailLower(email.fromEmail);
  const haystack = `${email.subject}\n${email.preview}\n${email.body}`;
  const phones = extractPhones(haystack);
  const calendly = !!(email.fromEmail && CALENDLY_FROM.test(email.fromEmail.split("@")[1] || ""));

  for (const prospect of prospects) {
    if (isNonDemoBookedProspect(prospect)) continue;
    const prospectEmail = normalizeEmailLower(prospect.email);
    if (fromEmail && prospectEmail && fromEmail === prospectEmail) return prospect;
    if (calendly && prospectEmail && haystack.toLowerCase().includes(prospectEmail)) return prospect;
    if (namesMatch(email.fromName, prospect.name)) return prospect;
    if (fullNameAppearsInText(prospect.name, haystack)) return prospect;
    const ten = normalizePhone10(prospect.phone);
    if (ten && phones.includes(ten)) return prospect;
  }
  return null;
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

export function parseIncomingEmailPayload(raw: unknown): IncomingEmail | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as {
    rule?: { type?: string };
    conversation?: {
      id?: string;
      subject?: string | null;
      account?: string | null;
      account_type?: string | null;
    };
    latest_message?: {
      id?: string;
      subject?: string;
      preview?: string;
      body?: string;
      type?: string;
      account?: string | { id?: string; type?: string } | null;
      account_type?: string | null;
      external_id?: string | null;
      references?: unknown;
      from_field?: { name?: string | null; address?: string | null; id?: string | null };
      to_fields?: Array<{ address?: string | null }>;
      cc_fields?: Array<{ address?: string | null }>;
      headers?: Record<string, string> | Array<{ name?: string; value?: string }>;
    };
  };
  const msg = root.latest_message;
  if (!msg) return null;
  const headers: Record<string, string> = {};
  if (Array.isArray(msg.headers)) {
    for (const h of msg.headers) {
      if (h?.name && typeof h.value === "string") headers[h.name] = h.value;
    }
  } else if (msg.headers && typeof msg.headers === "object") {
    for (const [k, v] of Object.entries(msg.headers)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  const collect = (fields?: Array<{ address?: string | null }>) =>
    (fields || [])
      .map((f) => normalizeEmailLower(f.address))
      .filter((v): v is string => !!v);

  const accountObj = msg.account && typeof msg.account === "object" ? msg.account : null;
  const accountId =
    asString(typeof msg.account === "string" ? msg.account : accountObj?.id) ||
    asString(root.conversation?.account);
  const accountType =
    asString(msg.account_type) ||
    asString(accountObj?.type) ||
    asString(root.conversation?.account_type);

  return {
    conversationId: typeof root.conversation?.id === "string" ? root.conversation.id : null,
    messageId: typeof msg.id === "string" ? msg.id : null,
    fromEmail: normalizeEmailLower(msg.from_field?.address),
    fromName: msg.from_field?.name?.trim() || null,
    toEmails: collect(msg.to_fields),
    ccEmails: collect(msg.cc_fields),
    subject: typeof msg.subject === "string" ? msg.subject : "",
    preview: typeof msg.preview === "string" ? msg.preview : "",
    body: typeof msg.body === "string" ? msg.body : "",
    headers,
    conversationSubject: asString(root.conversation?.subject),
    messageType: asString(msg.type),
    accountId,
    accountType,
    references: asStringArray(msg.references),
    externalId: asString(msg.external_id),
    ruleType: asString(root.rule?.type),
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

/** Only confirmed email conversations may be auto-closed. Unknown channel = fail-open. */
export function isClosableEmailConversation(
  email: IncomingEmail,
  env: EmailFilterEnv = process.env
): boolean {
  if (!email.conversationId) return false;
  if (isSendBlueOrCustomChannel(email, env)) return false;
  const type = (email.messageType || "").toLowerCase();
  if (type && EMAIL_MESSAGE_TYPES.has(type)) return true;
  if (email.fromEmail && email.fromEmail.includes("@")) return true;
  if (email.ruleType === "incoming_email") return true;
  return false;
}

export function shouldAutoCloseDecision(decision: EmailFilterDecision): boolean {
  if (decision.action === "route_to_mia" || decision.action === "dry_run") return false;
  if (FAIL_OPEN_REASONS.has(decision.reason)) return false;
  if (decision.action === "exclude_client") return true;
  if (decision.action === "skip_noise") return true;
  if (decision.reason === "ai_not_demo") return true;
  return false;
}

export function dryRunDisposition(decision: EmailFilterDecision): "would_route" | "would_close" | "would_leave_open" {
  if (decision.action === "route_to_mia") return "would_route";
  if (shouldAutoCloseDecision(decision)) return "would_close";
  return "would_leave_open";
}

export interface EmailFilterMutations {
  label(conversationId: string, labelId: string): Promise<boolean>;
  close(conversationId: string): Promise<boolean>;
}

export interface ApplyEmailFilterResult {
  labeled: boolean;
  closed: boolean;
  dryRun: boolean;
  disposition: "route_to_mia" | "close" | "leave_open" | "would_route" | "would_close" | "would_leave_open";
}

export async function applyEmailFilterMutations(opts: {
  live: boolean;
  autoCloseEnabled: boolean;
  decision: EmailFilterDecision;
  email: IncomingEmail;
  labelId?: string | null;
  env?: EmailFilterEnv;
  mutations: EmailFilterMutations;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}): Promise<ApplyEmailFilterResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((message, extra) => console.info(message, extra || {}));
  const conversationId = opts.email.conversationId;

  if (!opts.live) {
    const disposition = dryRunDisposition(opts.decision);
    log("missive email filter dry-run", {
      disposition,
      reason: opts.decision.reason,
    });
    return { labeled: false, closed: false, dryRun: true, disposition };
  }

  if (opts.decision.action === "route_to_mia") {
    let labeled = false;
    if (opts.labelId && conversationId) {
      labeled = await opts.mutations.label(conversationId, opts.labelId);
    }
    return { labeled, closed: false, dryRun: false, disposition: "route_to_mia" };
  }

  const canClose =
    opts.autoCloseEnabled &&
    shouldAutoCloseDecision(opts.decision) &&
    isClosableEmailConversation(opts.email, env) &&
    !!conversationId;

  if (!canClose) {
    return { labeled: false, closed: false, dryRun: false, disposition: "leave_open" };
  }

  const closed = await opts.mutations.close(conversationId!);
  return { labeled: false, closed, dryRun: false, disposition: "close" };
}

export async function decideEmailFilter(
  email: IncomingEmail,
  lookups: EmailFilterLookups,
  opts: {
    now?: Date;
    classifyUnknown?: (email: IncomingEmail) => Promise<boolean | null>;
  } = {}
): Promise<EmailFilterDecision> {
  if (!hitsCloserInbox(email)) {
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
  } catch {
    return { action: "exclude_client", reason: "client_lookup_failed" };
  }

  // Hiring / SDR / contractor / internal ops digests beat booked-prospect matching.
  if (looksLikeHiringOrOps(email)) {
    return { action: "skip_noise", reason: "hiring_or_ops" };
  }

  // Step 2 — exact & soft booked-prospect match.
  let prospects: BookedProspect[] = [];
  try {
    prospects = await lookups.findBookedProspects(opts.now ?? new Date());
  } catch {
    prospects = [];
  }
  const booked = matchBookedProspect(email, prospects);
  if (booked) {
    return {
      action: "route_to_mia",
      reason: "booked_prospect_match",
      matchedProspect: booked.name,
    };
  }

  // Calendly demo notifications that did not match a stored booking still skip
  // unless the preview looks like a demo — handled as prospect match above.
  if (email.fromEmail && CALENDLY_FROM.test(email.fromEmail.split("@")[1] || "")) {
    if (DEMO_HINT.test(`${email.subject} ${email.preview}`)) {
      return { action: "route_to_mia", reason: "calendly_demo_notification" };
    }
    return { action: "skip_noise", reason: "calendly_non_demo" };
  }

  // Step 3 — automated noise.
  if (isAutomatedNoise(email)) {
    return { action: "skip_noise", reason: "automated_noise" };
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
    } catch {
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
