// Missive REST client for the SendBlue custom-channel bridge + sidebar.
//
// Kill switch: every bridge call no-ops unless missiveEnabled() — which
// requires MISSIVE_BRIDGE_ENABLED === "true" AND a token AND a channel id.
//
// Rate limits (Missive): 5 concurrent, 300/min, 900/15min. On 429/5xx we retry
// up to 2 times honoring Retry-After, inside a 3-second total budget so webhook
// handlers stay fast.
//
// CRITICAL quirk: POST /v1/messages can return HTTP 201 with an EMPTY body.
// 200/201 are success; the body is read as text and parsed only when non-empty.
// A missing conversation id is normal and harvested later (outgoing webhook,
// sidebar thread selection, or the bounded scan below).
//
// No secrets, message text, or prospect PII in logs — event names, ids, status
// codes, and err.message only.

const MISSIVE_BASE = "https://public.missiveapp.com/v1";
const RETRY_BUDGET_MS = 3000;
const MAX_RETRIES = 2;

type EnvLike = { [key: string]: string | undefined };
type FetchLike = typeof fetch;

export function missiveEnabled(env: EnvLike = process.env): boolean {
  return (
    env.MISSIVE_BRIDGE_ENABLED === "true" &&
    !!env.MISSIVE_API_TOKEN &&
    !!env.MISSIVE_CUSTOM_CHANNEL_ID
  );
}

function headers(env: EnvLike): Record<string, string> {
  return {
    Authorization: `Bearer ${env.MISSIVE_API_TOKEN}`,
    "Content-Type": "application/json",
  };
}

function retryDelayMs(res: { headers: { get(n: string): string | null } }, attempt: number): number {
  const ra = Number(res.headers.get("retry-after"));
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, RETRY_BUDGET_MS);
  return 300 * (attempt + 1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fetch with bounded retries on 429/5xx. Throws on network error after retries. */
async function missiveFetch(
  path: string,
  init: RequestInit,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<Response> {
  const started = Date.now();
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetchImpl(`${MISSIVE_BASE}${path}`, {
        ...init,
        headers: { ...headers(env), ...(init.headers || {}) },
      });
      if (res.status !== 429 && res.status < 500) return res;
      lastErr = new Error(`missive_http_${res.status}`);
      const delay = retryDelayMs(res, attempt);
      if (attempt === MAX_RETRIES || Date.now() + delay - started > RETRY_BUDGET_MS) return res;
      await sleep(delay);
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRIES || Date.now() - started > RETRY_BUDGET_MS) throw err;
      await sleep(200 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("missive_fetch_failed");
}

export interface PostMessageOptions {
  groupId: string;
  fromName: string;
  fromId: string;
  bodyHtml: string;
  externalId: string; // SendBlue message handle (or fallback hash)
  outbound: boolean;
  deliveredAt?: number; // unix seconds
  conversationId?: string | null;
  conversationSubject?: string | null;
  addSharedLabels?: string[];
}

export interface PostMessageResult {
  ok: boolean;
  status: number;
  conversationId: string | null;
}

export const GRASSFED_SENDBLUE_FIELD = {
  id: "+13137683591",
  username: "Grassfed SendBlue",
  name: "Grassfed SendBlue",
};

/** Append one SendBlue group message into the Missive custom channel. */
export async function postCustomChannelMessage(
  opts: PostMessageOptions,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<PostMessageResult> {
  const prospectField = { id: opts.fromId, username: opts.fromId, name: opts.fromName };
  const message: Record<string, unknown> = {
    account: env.MISSIVE_CUSTOM_CHANNEL_ID,
    from_field: opts.outbound ? GRASSFED_SENDBLUE_FIELD : prospectField,
    to_fields: [opts.outbound ? prospectField : GRASSFED_SENDBLUE_FIELD],
    references: [`sb-group:${opts.groupId}`],
    external_id: `sb-msg:${opts.externalId}`,
    body: opts.bodyHtml,
    // NOTE: no `notification` — that field belongs to /v1/posts, not /v1/messages.
  };
  if (env.MISSIVE_ORGANIZATION_ID) message.organization = env.MISSIVE_ORGANIZATION_ID;
  if (opts.deliveredAt) message.delivered_at = opts.deliveredAt;
  if (opts.conversationId) message.conversation = opts.conversationId;
  // Always stamp a human subject when we have one so Missive's conversation
  // list shows the lead name instead of a phone number or group id.
  if (opts.conversationSubject) message.conversation_subject = opts.conversationSubject;
  if (opts.addSharedLabels?.length) message.add_shared_labels = opts.addSharedLabels;

  const res = await missiveFetch(
    "/messages",
    { method: "POST", body: JSON.stringify({ messages: message }) },
    env,
    fetchImpl
  );
  const ok = res.status === 200 || res.status === 201;
  if (!ok) {
    return { ok: false, status: res.status, conversationId: null };
  }
  // Empty 201 body is documented behavior — success with no payload.
  let conversationId: string | null = null;
  try {
    const text = await res.text();
    if (text && text.trim()) {
      const data = JSON.parse(text) as {
        messages?: { conversation?: string | { id?: string } };
      };
      const conv = data?.messages?.conversation;
      if (typeof conv === "string") conversationId = conv;
      else if (conv && typeof conv.id === "string") conversationId = conv.id;
    }
  } catch {
    // Unparseable success body — treat as empty; the id is harvested later.
  }
  return { ok: true, status: res.status, conversationId };
}

export interface MissiveMessageSummary {
  id?: string;
  type?: string | null;
  external_id?: string | null;
  references?: string[] | null;
}

export interface MissiveAddressField {
  name?: string | null;
  address?: string | null;
}

export interface MissiveMessageDetail {
  id?: string;
  subject?: string | null;
  preview?: string | null;
  body?: string | null;
  headers?: Record<string, string> | null;
  type?: string | null;
  account?: string | null;
  external_id?: string | null;
  references?: string[] | null;
  from_field?: MissiveAddressField | null;
  to_fields?: MissiveAddressField[] | null;
  cc_fields?: MissiveAddressField[] | null;
}

function normalizeAddressField(raw: unknown): MissiveAddressField | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as { name?: unknown; address?: unknown };
  return {
    name: typeof rec.name === "string" ? rec.name : null,
    address: typeof rec.address === "string" ? rec.address : null,
  };
}

function normalizeAddressFields(raw: unknown): MissiveAddressField[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .map((item) => normalizeAddressField(item))
    .filter((item): item is MissiveAddressField => !!item);
}

function normalizeHeaders(raw: unknown): Record<string, string> | null {
  if (!raw) return null;
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const name = (item as { name?: unknown }).name;
      const value = (item as { value?: unknown }).value;
      if (typeof name === "string" && typeof value === "string") out[name] = value;
    }
    return out;
  }
  if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  return null;
}

/** Full message (headers + body). Used by the email filter; never logs PII. */
export async function getMissiveMessage(
  messageId: string,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<MissiveMessageDetail | null> {
  if (!env.MISSIVE_API_TOKEN) return null;
  const res = await missiveFetch(
    `/messages/${encodeURIComponent(messageId)}`,
    { method: "GET" },
    env,
    fetchImpl
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error("missive message fetch failed:", {
      status: res.status,
      body: errText.slice(0, 300),
    });
    return null;
  }
  const data = (await res.json().catch(() => null)) as {
    messages?: Record<string, unknown> | Array<Record<string, unknown>>;
  } | null;
  const raw = data?.messages;
  const msg = Array.isArray(raw) ? raw[0] : raw;
  if (!msg || typeof msg !== "object") return null;
  return {
    id: typeof msg.id === "string" ? msg.id : undefined,
    subject: typeof msg.subject === "string" ? msg.subject : null,
    preview: typeof msg.preview === "string" ? msg.preview : null,
    body: typeof msg.body === "string" ? msg.body : null,
    headers: normalizeHeaders(msg.headers),
    type: typeof msg.type === "string" ? msg.type : null,
    account: typeof msg.account === "string" ? msg.account : null,
    external_id: typeof msg.external_id === "string" ? msg.external_id : null,
    references: Array.isArray(msg.references)
      ? msg.references.filter((r): r is string => typeof r === "string")
      : null,
    from_field: normalizeAddressField(msg.from_field),
    to_fields: normalizeAddressFields(msg.to_fields),
    cc_fields: normalizeAddressFields(msg.cc_fields),
  };
}

/** Silently rename conversations so SendBlue threads show the lead name. */
export async function updateConversationSubjects(
  updates: Array<{ id: string; subject: string }>,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  for (let i = 0; i < updates.length; i += 25) {
    const batch = updates.slice(i, i + 25);
    const ids = batch.map((u) => encodeURIComponent(u.id)).join(",");
    const body = {
      conversations: batch.map((u) => ({
        id: u.id,
        subject: u.subject,
        ...(env.MISSIVE_ORGANIZATION_ID ? { organization: env.MISSIVE_ORGANIZATION_ID } : {}),
      })),
    };
    try {
      await missiveFetch(
        `/conversations/${ids}`,
        { method: "PATCH", body: JSON.stringify(body) },
        env,
        fetchImpl
      );
    } catch (err) {
      console.error(
        "missive subject update failed:",
        err instanceof Error ? err.message : "error"
      );
    }
  }
}

/** Messages of one conversation (summaries include external_id + references). */
export async function getConversationMessages(
  conversationId: string,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<MissiveMessageSummary[]> {
  const res = await missiveFetch(
    `/conversations/${encodeURIComponent(conversationId)}/messages`,
    { method: "GET" },
    env,
    fetchImpl
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error("missive conversation messages failed:", {
      status: res.status,
      body: errText.slice(0, 300),
    });
    return [];
  }
  const data = (await res.json().catch(() => null)) as {
    messages?: Array<MissiveMessageSummary & { type?: unknown }>;
  } | null;
  if (!Array.isArray(data?.messages)) return [];
  return data.messages.map((m) => ({
    id: m.id,
    type: typeof m.type === "string" ? m.type : null,
    external_id: m.external_id ?? null,
    references: m.references ?? null,
  }));
}

/** True when any message in the list belongs to this SendBlue group. */
export function messagesBelongToGroup(
  messages: MissiveMessageSummary[],
  groupId: string,
  knownHandles: Set<string>
): boolean {
  const groupRef = `sb-group:${groupId}`;
  for (const m of messages) {
    if (Array.isArray(m.references) && m.references.includes(groupRef)) return true;
    const ext = m.external_id;
    if (ext && ext.startsWith("sb-msg:") && knownHandles.has(ext.slice("sb-msg:".length))) return true;
  }
  return false;
}

interface ConversationSummary {
  id: string;
  last_activity_at?: number;
}

/**
 * Bounded scan for the conversation holding a group's messages: pages of 50 via
 * `until`, max 5 pages, bounded to the last 14 days. Used by the sidebar "Find
 * chat" button and opportunistically by the 10-min cron — never in webhooks.
 */
export async function discoverConversationForGroup(
  groupId: string,
  knownHandles: Set<string>,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch,
  nowMs: number = Date.now()
): Promise<string | null> {
  const cutoff = Math.floor(nowMs / 1000) - 14 * 24 * 60 * 60;
  let until: number | undefined;
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ all: "true", limit: "50" });
    if (env.MISSIVE_ORGANIZATION_ID) params.set("organization", env.MISSIVE_ORGANIZATION_ID);
    if (until) params.set("until", String(until));
    const res = await missiveFetch(`/conversations?${params}`, { method: "GET" }, env, fetchImpl);
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { conversations?: ConversationSummary[] } | null;
    const conversations = Array.isArray(data?.conversations) ? data!.conversations! : [];
    if (conversations.length === 0) return null;
    for (const conv of conversations) {
      if (!conv?.id) continue;
      if (conv.last_activity_at && conv.last_activity_at < cutoff) return null;
      const messages = await getConversationMessages(conv.id, env, fetchImpl);
      if (messagesBelongToGroup(messages, groupId, knownHandles)) return conv.id;
    }
    const oldest = conversations[conversations.length - 1]?.last_activity_at;
    if (!oldest || oldest < cutoff) return null;
    until = oldest;
  }
  return null;
}

export interface LabelUpdate {
  id: string; // conversation id
  addSharedLabels?: string[];
  removeSharedLabels?: string[];
}

export interface LabelUpdateResult {
  requestedId: string;
  /** Different from requestedId when Missive merged the conversation. */
  resultId: string | null;
  ok: boolean;
}

/** Batch label updates — PATCH /v1/conversations/:id1,:id2 in batches of 25. */
export async function setConversationLabelsBatch(
  updates: LabelUpdate[],
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<LabelUpdateResult[]> {
  const results: LabelUpdateResult[] = [];
  for (let i = 0; i < updates.length; i += 25) {
    const batch = updates.slice(i, i + 25);
    const ids = batch.map((u) => encodeURIComponent(u.id)).join(",");
    const body = {
      conversations: batch.map((u) => ({
        id: u.id,
        ...(env.MISSIVE_ORGANIZATION_ID ? { organization: env.MISSIVE_ORGANIZATION_ID } : {}),
        ...(u.addSharedLabels?.length ? { add_shared_labels: u.addSharedLabels } : {}),
        ...(u.removeSharedLabels?.length ? { remove_shared_labels: u.removeSharedLabels } : {}),
      })),
    };
    try {
      const res = await missiveFetch(
        `/conversations/${ids}`,
        { method: "PATCH", body: JSON.stringify(body) },
        env,
        fetchImpl
      );
      let errBody = "";
      const data = res.ok
        ? ((await res.json().catch(() => null)) as { conversations?: { id?: string }[] } | null)
        : null;
      if (!res.ok) {
        errBody = await res.text().catch(() => "");
        console.error("missive label batch failed:", {
          status: res.status,
          body: errBody.slice(0, 300),
        });
      }
      const returned = Array.isArray(data?.conversations) ? data!.conversations! : [];
      for (let j = 0; j < batch.length; j++) {
        results.push({
          requestedId: batch[j].id,
          resultId: returned[j]?.id ?? (res.ok ? batch[j].id : null),
          ok: res.ok,
        });
      }
    } catch (err) {
      for (const u of batch) results.push({ requestedId: u.id, resultId: null, ok: false });
      console.error("missive label batch failed:", err instanceof Error ? err.message : "error");
    }
  }
  return results;
}
