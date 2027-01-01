// Missive REST client for the SendBlue custom-channel bridge + sidebar.
//
// Kill switch: every bridge call no-ops unless missiveEnabled() — which
// requires MISSIVE_BRIDGE_ENABLED === "true" AND a token AND a channel id.
//
// Rate limits (Missive): 5 concurrent, 300/min, 900/15min. Webhook posts retry
// inside a 3-second budget so handlers stay fast. Label updates run on the
// 10-minute refresh, so they wait the full Retry-After (header or JSON body),
// back off, and send one batch at a time.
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
const REQUEST_TIMEOUT_MS = 4000;
const DISCOVER_BUDGET_MS = 8000;
const DISCOVER_CONCURRENCY = 5;
const DISCOVER_MAX_PAGES = 20;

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

interface RetryPolicy {
  budgetMs: number;
  maxRetries: number;
  /** Label refresh can wait out Missive's Retry-After. Webhook posts cannot. */
  honorFullRetryAfter: boolean;
  sleep?: (ms: number) => Promise<void>;
}

const WEBHOOK_RETRY: RetryPolicy = {
  budgetMs: RETRY_BUDGET_MS,
  maxRetries: MAX_RETRIES,
  honorFullRetryAfter: false,
};

/** Cron label sync: wait out 429s instead of marking the refresh partial. */
export const LABEL_RETRY: RetryPolicy = {
  budgetMs: 120_000,
  maxRetries: 6,
  honorFullRetryAfter: true,
};

const LABEL_BATCH_GAP_MS = 250;
const LABEL_RETRY_AFTER_CAP_MS = 60_000;

function headerRetryAfterMs(res: { headers: { get(n: string): string | null } }): number | null {
  const ra = Number(res.headers.get("retry-after"));
  if (Number.isFinite(ra) && ra > 0) return ra * 1000;
  return null;
}

async function retryAfterMs(res: Response): Promise<number | null> {
  const header = headerRetryAfterMs(res);
  if (header != null) return header;
  try {
    const data = (await res.clone().json()) as {
      retry_after?: unknown;
      error?: { params?: { retry_after?: unknown } };
    };
    const ra = Number(data?.error?.params?.retry_after ?? data?.retry_after);
    if (Number.isFinite(ra) && ra > 0) return ra * 1000;
  } catch {
    // Body is optional. Fall through to exponential backoff.
  }
  return null;
}

function retryDelayMs(
  retryAfter: number | null,
  attempt: number,
  policy: RetryPolicy
): number {
  const backoff = policy.honorFullRetryAfter ? 500 * 2 ** attempt : 300 * (attempt + 1);
  if (retryAfter != null && retryAfter > 0) {
    if (!policy.honorFullRetryAfter) return Math.min(retryAfter, policy.budgetMs);
    // Wait the full Retry-After, and at least the backoff for this attempt.
    return Math.min(Math.max(retryAfter, backoff), LABEL_RETRY_AFTER_CAP_MS);
  }
  return backoff;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fetch with bounded retries on 429/5xx. Throws on network error after retries. */
async function missiveFetch(
  path: string,
  init: RequestInit,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch,
  policy: RetryPolicy = WEBHOOK_RETRY
): Promise<Response> {
  const started = Date.now();
  const pause = policy.sleep ?? sleep;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
    try {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      const res = await fetchImpl(`${MISSIVE_BASE}${path}`, {
        ...init,
        signal,
        headers: { ...headers(env), ...(init.headers || {}) },
      });
      if (res.status !== 429 && res.status < 500) return res;
      lastErr = new Error(`missive_http_${res.status}`);
      const delay = retryDelayMs(await retryAfterMs(res), attempt, policy);
      if (attempt === policy.maxRetries || Date.now() + delay - started > policy.budgetMs) return res;
      await pause(delay);
    } catch (err) {
      lastErr = err;
      if (attempt === policy.maxRetries || Date.now() - started > policy.budgetMs) throw err;
      await pause(policy.honorFullRetryAfter ? 500 * 2 ** attempt : 200 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("missive_fetch_failed");
}

let labelQueue: Promise<unknown> = Promise.resolve();

function enqueueLabelWork<T>(work: () => Promise<T>): Promise<T> {
  const run = labelQueue.then(work, work);
  labelQueue = run.then(() => undefined, () => undefined);
  return run;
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
  delivered_at?: number;
  preview?: string;
  sender?: string;
  id?: string;
  type?: string | null;
  external_id?: string | null;
  references?: string[] | null;
  /** Every To/CC address on the message. */
  recipients?: string[];
}

export interface MissiveAddressField {
  name?: string | null;
  address?: string | null;
}

export interface MissiveMessageDetail {
  delivered_at?: number;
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
    delivered_at: typeof msg.delivered_at === "number" ? msg.delivered_at : undefined,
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
    messages?: Array<MissiveMessageSummary & { type?: unknown; from_field?: unknown; to_fields?: unknown; cc_fields?: unknown }>;
  } | null;
  if (!Array.isArray(data?.messages)) return [];
  return data.messages.map((m) => ({
    id: m.id,
    delivered_at: m.delivered_at,
    preview: m.preview,
    sender: normalizeAddressField(m.from_field)?.address || undefined,
    type: typeof m.type === "string" ? m.type : null,
    external_id: m.external_id ?? null,
    references: m.references ?? null,
    recipients: [...(normalizeAddressFields(m.to_fields) || []), ...(normalizeAddressFields(m.cc_fields) || [])]
      .map((f) => f.address || "")
      .filter(Boolean),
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

interface ConversationAuthor {
  name?: string | null;
  address?: string | null;
}

interface ConversationSummary {
  id: string;
  last_activity_at?: number;
  subject?: string | null;
  latest_message_subject?: string | null;
  authors?: ConversationAuthor[] | null;
}

export interface DiscoverConversationOptions {
  budgetMs?: number;
  maxPages?: number;
  concurrency?: number;
}

/** Conversation list metadata already names this SendBlue group. */
export function conversationMetadataMatchesGroup(
  conv: Pick<ConversationSummary, "subject" | "latest_message_subject">,
  groupId: string
): boolean {
  const hay = `${conv.subject || ""} ${conv.latest_message_subject || ""}`;
  return hay.includes(`sb-group:${groupId}`);
}

function authorLooksLikeEmail(address: string | null | undefined): boolean {
  return !!address && address.includes("@");
}

/**
 * Custom-channel SendBlue threads rarely have email authors. Skip obvious
 * email conversations so discovery does not fetch hundreds of unrelated
 * message lists. Missing author data stays a candidate.
 */
export function conversationLooksLikeSendblue(conv: ConversationSummary): boolean {
  const authors = Array.isArray(conv.authors) ? conv.authors : [];
  if (authors.length === 0) return true;
  if (authors.some((a) => authorLooksLikeEmail(a.address))) return false;
  return true;
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function listConversationPage(
  until: number | undefined,
  env: EnvLike,
  fetchImpl: FetchLike
): Promise<ConversationSummary[] | null> {
  const params = new URLSearchParams({ all: "true", limit: "50" });
  if (env.MISSIVE_ORGANIZATION_ID) params.set("organization", env.MISSIVE_ORGANIZATION_ID);
  if (until) params.set("until", String(until));
  const res = await missiveFetch(`/conversations?${params}`, { method: "GET" }, env, fetchImpl);
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as {
    conversations?: Array<ConversationSummary & { authors?: unknown }>;
  } | null;
  const conversations = Array.isArray(data?.conversations) ? data!.conversations! : [];
  return conversations.map((conv) => ({
    id: conv.id,
    last_activity_at: conv.last_activity_at,
    subject: typeof conv.subject === "string" ? conv.subject : null,
    latest_message_subject:
      typeof conv.latest_message_subject === "string" ? conv.latest_message_subject : null,
    authors: Array.isArray(conv.authors)
      ? conv.authors.map((a) => ({
          name: typeof (a as ConversationAuthor)?.name === "string" ? (a as ConversationAuthor).name : null,
          address:
            typeof (a as ConversationAuthor)?.address === "string"
              ? (a as ConversationAuthor).address
              : null,
        }))
      : null,
  }));
}

/**
 * Scan for the conversation holding a group's messages. Checks list metadata
 * (`subject` / `sb-group:` references) before fetching messages, parallelizes
 * message lookups, and stops at a time budget so Open Chat cannot hang.
 */
export async function discoverConversationForGroup(
  groupId: string,
  knownHandles: Set<string>,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch,
  nowMs: number = Date.now(),
  opts: DiscoverConversationOptions = {}
): Promise<string | null> {
  const found = await discoverConversationsForGroups(
    [{ groupId, handles: knownHandles }],
    env,
    fetchImpl,
    nowMs,
    opts
  );
  return found.get(groupId) ?? null;
}

/** One conversation-list walk that can link several unmapped SendBlue groups. */
export async function discoverConversationsForGroups(
  groups: Array<{ groupId: string; handles: Set<string> }>,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch,
  nowMs: number = Date.now(),
  opts: DiscoverConversationOptions = {}
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (groups.length === 0) return found;
  const budgetMs = opts.budgetMs ?? DISCOVER_BUDGET_MS;
  const maxPages = opts.maxPages ?? DISCOVER_MAX_PAGES;
  const concurrency = opts.concurrency ?? DISCOVER_CONCURRENCY;
  const deadline = Date.now() + budgetMs;
  const cutoff = Math.floor(nowMs / 1000) - 14 * 24 * 60 * 60;
  const pending = new Map(groups.map((g) => [g.groupId, g.handles]));
  let until: number | undefined;

  for (let page = 0; page < maxPages && pending.size > 0; page++) {
    if (Date.now() >= deadline) break;
    let conversations: ConversationSummary[] | null;
    try {
      conversations = await listConversationPage(until, env, fetchImpl);
    } catch {
      break;
    }
    if (!conversations || conversations.length === 0) break;

    const inWindow = conversations.filter(
      (conv) => conv?.id && !(conv.last_activity_at && conv.last_activity_at < cutoff)
    );

    for (const conv of inWindow) {
      for (const groupId of [...pending.keys()]) {
        if (conversationMetadataMatchesGroup(conv, groupId)) {
          found.set(groupId, conv.id);
          pending.delete(groupId);
        }
      }
    }
    if (pending.size === 0) break;

    const candidates = inWindow.filter((conv) => conversationLooksLikeSendblue(conv));
    for (let i = 0; i < candidates.length && pending.size > 0; i += concurrency) {
      if (Date.now() >= deadline) break;
      const batch = candidates.slice(i, i + concurrency);
      const fetched = await mapPool(batch, concurrency, async (conv) => {
        try {
          const messages = await getConversationMessages(conv.id, env, fetchImpl);
          return { conv, messages };
        } catch {
          return { conv, messages: [] as MissiveMessageSummary[] };
        }
      });
      for (const { conv, messages } of fetched) {
        for (const [groupId, handles] of [...pending.entries()]) {
          if (messagesBelongToGroup(messages, groupId, handles)) {
            found.set(groupId, conv.id);
            pending.delete(groupId);
          }
        }
      }
    }

    const oldest = conversations[conversations.length - 1]?.last_activity_at;
    if (!oldest || oldest < cutoff) break;
    until = oldest;
    if (conversations.some((c) => c.last_activity_at && c.last_activity_at < cutoff)) break;
  }
  return found;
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

// Missive requires exactly one operation per conversation. A merged group
// can appear under two mapping rows. Keep the union of their needed labels.
function combineLabels(updates: LabelUpdate[]): LabelUpdate[] {
  const unique = new Map<string, { add: Set<string>; remove: Set<string> }>();
  for (const update of updates) {
    const entry = unique.get(update.id) ?? { add: new Set<string>(), remove: new Set<string>() };
    update.addSharedLabels?.forEach(label => entry.add.add(label));
    update.removeSharedLabels?.forEach(label => entry.remove.add(label));
    unique.set(update.id, entry);
  }
  return Array.from(unique, ([id, { add, remove }]) => ({
    id, addSharedLabels: [...add], removeSharedLabels: [...remove].filter(label => !add.has(label)),
  }));
}

export interface LabelBatchOptions {
  sleep?: (ms: number) => Promise<void>;
  gapMs?: number;
}

/** Batch label updates — PATCH /v1/conversations/:id1,:id2 in batches of 25. */
export async function setConversationLabelsBatch(
  updates: LabelUpdate[],
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch,
  opts: LabelBatchOptions = {}
): Promise<LabelUpdateResult[]> {
  return enqueueLabelWork(() => patchLabelBatches(updates, env, fetchImpl, opts));
}

async function patchLabelBatches(
  updates: LabelUpdate[],
  env: EnvLike,
  fetchImpl: FetchLike,
  opts: LabelBatchOptions
): Promise<LabelUpdateResult[]> {
  const results: LabelUpdateResult[] = [];
  const unique = combineLabels(updates);
  const pause = opts.sleep ?? sleep;
  const gapMs = opts.gapMs ?? LABEL_BATCH_GAP_MS;
  const policy: RetryPolicy = { ...LABEL_RETRY, sleep: opts.sleep };
  for (let i = 0; i < unique.length; i += 25) {
    if (i > 0 && gapMs > 0) await pause(gapMs);
    const batch = unique.slice(i, i + 25);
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
        fetchImpl,
        policy
      );
      const data = res.ok
        ? ((await res.json().catch(() => null)) as { conversations?: { id?: string }[] } | null)
        : null;
      if (!res.ok) console.error("missive label batch failed", { status: res.status, count: batch.length });
      // Never associate the wrong SendBlue recipient with a conversation if
      // the API reorders its results or returns an incomplete set.
      const returned = new Set(Array.isArray(data?.conversations)
        ? data.conversations.map(c => c.id).filter((id): id is string => !!id)
        : []);
      const unknown = [...returned].filter(id => !batch.some(u => u.id === id));
      const singleMerge = returned.size === batch.length && unknown.length === 1 ? unknown[0] : null;
      for (const { id } of batch) {
        const resultId = returned.has(id) ? id : singleMerge;
        results.push({ requestedId: id, resultId, ok: resultId !== null });
      }
    } catch (err) {
      for (const u of batch) results.push({ requestedId: u.id, resultId: null, ok: false });
      console.error("missive label batch failed:", err instanceof Error ? err.message : "error");
    }
  }
  return results;
}

/** Never remove a parent on a failed read or a merged conversation. */
export async function getSharedLabelIds(
  id: string,
  env: EnvLike = process.env,
  fetchImpl: FetchLike = fetch
): Promise<string[] | null> {
  try {
    const res = await missiveFetch(`/conversations/${encodeURIComponent(id)}`, { method: "GET" }, env, fetchImpl);
    if (!res.ok) return null;
    const data = await res.json() as { conversations?: { id: string; shared_labels?: { id: string }[] }[] };
    const labels = data.conversations?.find(c => c.id === id)?.shared_labels;
    if (!Array.isArray(labels) || labels.some(l => !l.id)) return null;
    return labels.map(l => l.id);
  } catch {
    return null;
  }
}
