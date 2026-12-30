// SendBlue iMessage client — show-rate confirmations.
//
// The dedicated line is an "AI Agent" line: it can only REPLY into a group it
// has already been added to (the setter creates the group at booking and adds
// the line). It cannot cold-initiate. So every confirmation is a reply into an
// existing group via /api/send-group-message with the captured group_id.
//
// SAFETY: nothing is delivered unless SENDBLUE_LIVE === "true".
// `live: false` forces a dry-run. `live: true` does NOT override the kill
// switch — a caller cannot text while the env var is off.

const BASE = process.env.SENDBLUE_BASE_URL || "https://api.sendblue.co";
const KEY_ID = process.env.SENDBLUE_API_KEY_ID;
const SECRET = process.env.SENDBLUE_API_SECRET;

/** The dedicated line's E.164 number, used as from_number and to exclude it from group participants. */
export const SENDBLUE_LINE = process.env.SENDBLUE_LINE_NUMBER || "";

/** Global kill-switch: real sends only happen when this is explicitly true. */
export function isLive(): boolean {
  return process.env.SENDBLUE_LIVE === "true";
}

/**
 * Provider gate. `false` always dry-runs. Any other value still requires
 * SENDBLUE_LIVE === "true", so a stale `live: true` cannot text prospects.
 */
export function providerMaySend(requested?: boolean): boolean {
  if (requested === false) return false;
  return isLive();
}

function authHeaders(): Record<string, string> {
  if (!KEY_ID || !SECRET) {
    throw new Error(
      "SendBlue credentials missing (SENDBLUE_API_KEY_ID / SENDBLUE_API_SECRET)"
    );
  }
  return {
    "Content-Type": "application/json",
    "sb-api-key-id": KEY_ID,
    "sb-api-secret-key": SECRET,
  };
}

export interface SendResult {
  status: string; // sent | queued | dry_run | ...
  messageHandle?: string;
  groupId?: string;
  dryRun: boolean;
  raw?: unknown;
}

export interface SendGroupOptions {
  /** Existing group to continue. Preferred — the only mode the AI Agent line supports. */
  groupId?: string;
  /** Only for first message that creates a group (Blue Ocean line only). */
  numbers?: string[];
  content: string;
  /** Video/image URL — used for the day-of testimonial. */
  mediaUrl?: string;
  /** Override the global kill-switch for this one call. */
  live?: boolean;
}

/**
 * Send a message into a SendBlue group. Returns a dry-run result unless live.
 */
export async function sendGroupMessage(opts: SendGroupOptions): Promise<SendResult> {
  const live = providerMaySend(opts.live);
  if (!live) {
    return {
      status: "dry_run",
      messageHandle: `dry_${Date.now()}`,
      groupId: opts.groupId,
      dryRun: true,
    };
  }

  const body: Record<string, unknown> = {};
  if (opts.content) body.content = opts.content; // omit when media-only
  if (opts.groupId) body.group_id = opts.groupId;
  if (opts.numbers) body.numbers = opts.numbers;
  if (opts.mediaUrl) body.media_url = opts.mediaUrl;
  if (SENDBLUE_LINE) body.from_number = SENDBLUE_LINE;

  const res = await fetch(`${BASE}/api/send-group-message`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`SendBlue send-group-message ${res.status}: ${JSON.stringify(data)}`);
  }
  return {
    status: (data.status as string) || "sent",
    messageHandle: data.message_handle as string | undefined,
    groupId: (data.group_id as string | undefined) || opts.groupId,
    dryRun: false,
    raw: data,
  };
}

/**
 * Send a 1:1 message. Authenticated Missive replies retain the receiving line.
 */
export async function sendMessage(opts: {
  fromNumber?: string;
  number: string;
  content: string;
  mediaUrl?: string;
  live?: boolean;
}): Promise<SendResult> {
  const live = providerMaySend(opts.live);
  if (!live) {
    return { status: "dry_run", messageHandle: `dry_${Date.now()}`, dryRun: true };
  }
  const body: Record<string, unknown> = { number: opts.number, content: opts.content };
  if (opts.mediaUrl) body.media_url = opts.mediaUrl;
  if (opts.fromNumber || SENDBLUE_LINE) body.from_number = opts.fromNumber || SENDBLUE_LINE;

  const res = await fetch(`${BASE}/api/send-message`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`SendBlue send-message ${res.status}: ${JSON.stringify(data)}`);
  }
  return {
    status: (data.status as string) || "sent",
    messageHandle: data.message_handle as string | undefined,
    dryRun: false,
    raw: data,
  };
}

/** iMessage-vs-SMS lookup for a number. Never throws — returns "unknown" on failure. */
export async function evaluateService(
  number: string
): Promise<"iMessage" | "SMS" | "unknown"> {
  try {
    const res = await fetch(
      `${BASE}/api/evaluate-service?number=${encodeURIComponent(number)}`,
      { headers: authHeaders() }
    );
    if (!res.ok) return "unknown";
    const data = await res.json();
    return (data.service as "iMessage" | "SMS") || "unknown";
  } catch {
    return "unknown";
  }
}

export interface SendblueMessage {
  message_type?: string | null;
  sendblue_number?: string | null;
  message_handle?: string | null;
  status?: string | null;
  opted_out?: boolean;
  media_url?: string | null;
  is_reaction?: boolean;
  group_id?: string | null;
  /** E.164, or the Apple ID email when this iMessage was sent from an email handle. */
  from_number?: string | null;
  /** Same identifier as from_number on an email-origin iMessage. */
  number?: string | null;
  to_number?: string | null;
  /**
   * Full group roster — the reliable member list. Plain strings: E.164 phones
   * and iMessage Apple Account emails. Email-only members are not in
   * `participant_numbers`; read this array (or a groups-API object's `handle`).
   */
  participants?: string[] | null;
  is_outbound?: boolean;
  content?: string | null;
  date_sent?: string | null;
}

/**
 * Recent message history (v2 API). This is how we discover setter-created
 * groups WITHOUT a dashboard webhook: poll before building each worklist and
 * map group_id -> participant phones.
 */
export async function listMessages(max = 500, groupId?: string): Promise<SendblueMessage[]> {
  const group = groupId ? "&group_id=" + encodeURIComponent(groupId) : "";
  const all: SendblueMessage[] = [];
  for (let offset = 0; offset < max; offset += 100) {
    const res = await fetch(
      `${BASE}/api/v2/messages?limit=100&offset=${offset}&order_direction=desc${group}`,
      { headers: authHeaders(), cache: "no-store" }
    );
    if (!res.ok) break;
    const data = await res.json().catch(() => null);
    const msgs = Array.isArray(data) ? data : data?.messages || data?.data || [];
    if (!Array.isArray(msgs)) break;
    all.push(...msgs);
    if (msgs.length < 100) break; // reached the end of history
  }
  return all;
}

/** List the numbers (lines) on this SendBlue account. */
export async function getLines(): Promise<string[]> {
  const res = await fetch(`${BASE}/api/lines`, { headers: authHeaders() });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({ numbers: [] }));
  return (data.numbers as string[]) || [];
}
