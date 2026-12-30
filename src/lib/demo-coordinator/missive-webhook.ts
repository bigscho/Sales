// Missive outgoing webhook processor: the coordinator typed a reply in Missive
// and it must go out through SendBlue — behind EVERY existing guard (opt-out,
// SENDBLUE_LIVE dry-run, internal-group refusal) with claim-first idempotency
// so a Missive retry can never double-text a prospect. Dependency-injected and
// pure of transport; the route wires prisma + sendblue + missive.

import { createHmac, createHash, timingSafeEqual } from "crypto";
import { contentHash, htmlToPlainText, WEBHOOK_BODY_CAP } from "./text";

/** Fail-closed HMAC check for X-Hook-Signature / X-Missive-Signature. */
export function verifyMissiveSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string | undefined
): boolean {
  if (!secret || !header) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
  const presented = header.trim();
  // Some senders omit the scheme prefix; accept both, constant-time.
  const candidate = presented.startsWith("sha256=") ? presented : `sha256=${presented}`;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export const SEND_TIMEOUT_MS = 8000;

export interface MissiveWebhookDeps {
  db: {
    /** Claim-first idempotency: create MissiveOutboundSend; "duplicate" on P2002. */
    claimOutbound(messageId: string, hash: string | null): Promise<"claimed" | "duplicate">;
    updateOutbound(
      messageId: string,
      data: {
        groupId?: string;
        status?: "pending" | "sent" | "dry_run" | "failed";
        failureReason?: "opted_out" | "sendblue_error" | "no_group" | "internal_group" | null;
        sendblueMessageHandle?: string;
      }
    ): Promise<void>;
    findGroupByConversation(conversationId: string): Promise<string | null | false>; // false = merged destinations
    /** null = unknown group. */
    getGroup(groupId: string): Promise<{ internal: boolean; prospectPhone: string | null } | null>;
    saveConversationId(groupId: string, conversationId: string): Promise<void>;
    groupsForForwardedHandles(handles: string[]): Promise<string[]>;
    /** Pre-register the echo so the bridge skips it instantly. */
    registerForwardedOutbound(handle: string, groupId: string): Promise<void>;
  };
  isOptedOut(phone: string | null, groupId: string): Promise<boolean>;
  sendGroupMessage(opts: { groupId: string; content: string }): Promise<{
    status: string;
    messageHandle?: string;
    dryRun: boolean;
  }>;
  fetchConversationMessages(
    conversationId: string
  ): Promise<Array<{ external_id?: string | null; references?: string[] | null }>>;
}

export interface WebhookOutcome {
  status: number;
  body: Record<string, unknown>;
}

interface ParsedPayload {
  messageId: string;
  conversationId: string;
  references: string[];
  bodyHtml: string;
  hadAttachments: boolean;
}

function parsePayload(rawBody: string): ParsedPayload | null {
  let data: unknown;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const root = data as {
    message?: {
      id?: unknown;
      body?: unknown;
      references?: unknown;
      attachments?: unknown;
    };
    conversation?: { id?: unknown };
  };
  const messageId = root?.message?.id;
  const conversationId = root?.conversation?.id;
  if (typeof messageId !== "string" || typeof conversationId !== "string") return null;
  return {
    messageId,
    conversationId,
    references: Array.isArray(root.message?.references)
      ? (root.message!.references as unknown[]).filter((r): r is string => typeof r === "string")
      : [],
    bodyHtml: typeof root.message?.body === "string" ? root.message.body : "",
    hadAttachments:
      Array.isArray(root.message?.attachments) && (root.message!.attachments as unknown[]).length > 0,
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("send_timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

const SB_GROUP_PREFIX = "sb-group:";
const SB_MSG_PREFIX = "sb-msg:";

async function resolveGroupId(
  payload: ParsedPayload,
  deps: MissiveWebhookDeps
): Promise<string | null> {
  // A merged conversation can refer to multiple recipients or sending
  // lines. Never choose a destination by database or message ordering.
  const mapped = await deps.db.findGroupByConversation(payload.conversationId);
  if (mapped === false) return null;
  const ids = new Set<string>();
  function collect(refs: string[]) {
    for (const ref of refs) {
      if (ref.startsWith(SB_GROUP_PREFIX) && ref.length > SB_GROUP_PREFIX.length) {
        ids.add(ref.slice(SB_GROUP_PREFIX.length));
      }
    }
  }
  if (mapped) ids.add(mapped);
  collect(payload.references);
  if (ids.size > 1) return null;
  try {
    // A merged conversation can retain a single stale mapping while the
    // history contains another recipient. Check even with a known mapping.
    const messages = await deps.fetchConversationMessages(payload.conversationId);
    const handles: string[] = [];
    for (const m of messages) {
      collect(m.references || []);
      if (m.external_id?.startsWith(SB_MSG_PREFIX)) handles.push(m.external_id.slice(SB_MSG_PREFIX.length));
    }
    const forwarded = handles.length ? await deps.db.groupsForForwardedHandles(handles) : [];
    for (const id of forwarded) ids.add(id);
    if (ids.size !== 1) return null;
    const [id] = ids;
    // Never infer a DM destination solely from a reference on a reply.
    if (id.startsWith("dm:") && !forwarded.includes(id)) return null;
    if (mapped) return mapped;
    if (await deps.db.getGroup(id)) {
      await deps.db.saveConversationId(id, payload.conversationId);
      return id;
    }
  } catch (err) {
    console.error(
      "missive webhook conversation scan failed:",
      err instanceof Error ? err.message : "error"
    );
  }
  return null;
}

/**
 * Process one Missive outgoing webhook. Signature is verified by the caller
 * (needs the raw body + header). Always 200 after the claim so Missive does not
 * retry sends we have decided on; failed rows are kept forever for the same
 * reason and surface in the sidebar as "Last reply NOT sent".
 */
export async function processMissiveOutgoing(
  rawBody: string,
  deps: MissiveWebhookDeps
): Promise<WebhookOutcome> {
  if (rawBody.length > WEBHOOK_BODY_CAP) {
    return { status: 413, body: { error: "payload_too_large" } };
  }
  const payload = parsePayload(rawBody);
  if (!payload) return { status: 200, body: { ignored: "bad_payload" } };

  const plainText = htmlToPlainText(payload.bodyHtml);
  const hash = plainText ? contentHash(plainText) : null;

  // Claim BEFORE any send decision — the unique missiveMessageId is the lock.
  const claim = await deps.db.claimOutbound(payload.messageId, hash);
  if (claim === "duplicate") return { status: 200, body: { duplicate: true } };

  const groupId = await resolveGroupId(payload, deps);
  if (!groupId) {
    await deps.db.updateOutbound(payload.messageId, {
      status: "failed",
      failureReason: "no_group",
    });
    console.error("missive webhook: no SendBlue group for conversation", payload.conversationId);
    return { status: 200, body: { sent: false, reason: "no_group" } };
  }
  await deps.db.updateOutbound(payload.messageId, { groupId });

  const group = await deps.db.getGroup(groupId);
  if (!group || group.internal) {
    await deps.db.updateOutbound(payload.messageId, {
      status: "failed",
      failureReason: "internal_group",
    });
    return { status: 200, body: { sent: false, reason: "internal_group" } };
  }

  // SMS opt-out — never send to an opted-out prospect, whatever Missive says.
  if (await deps.isOptedOut(group.prospectPhone, groupId)) {
    await deps.db.updateOutbound(payload.messageId, {
      status: "failed",
      failureReason: "opted_out",
    });
    return { status: 200, body: { sent: false, reason: "opted_out" } };
  }

  if (payload.hadAttachments) {
    console.log("missive webhook: hadAttachments=true", { messageId: payload.messageId });
  }
  if (!plainText) {
    await deps.db.updateOutbound(payload.messageId, {
      status: "failed",
      failureReason: "sendblue_error",
    });
    return { status: 200, body: { sent: false, reason: "empty_body" } };
  }

  try {
    const result = await withTimeout(
      deps.sendGroupMessage({ groupId, content: plainText }),
      SEND_TIMEOUT_MS
    );
    if (!result.dryRun && /^(?:ERROR|FAILED|REJECTED)$/i.test(result.status)) {
      throw new Error("provider rejected reply");
    }
    const status = result.dryRun ? "dry_run" : "sent";
    await deps.db.updateOutbound(payload.messageId, {
      status,
      ...(result.messageHandle ? { sendblueMessageHandle: result.messageHandle } : {}),
    });
    // Pre-register the echo (real handles only — dry handles never echo).
    if (result.messageHandle && !result.dryRun) {
      try {
        await deps.db.registerForwardedOutbound(result.messageHandle, groupId);
      } catch {
        // Echo pre-registration is belt-and-suspenders; the handle guard still works.
      }
    }
    return { status: 200, body: { sent: !result.dryRun, dryRun: result.dryRun } };
  } catch (err) {
    await deps.db.updateOutbound(payload.messageId, {
      status: "failed",
      failureReason: "sendblue_error",
    });
    console.error("missive webhook send failed:", err instanceof Error ? err.name : "error");
    return { status: 200, body: { sent: false, reason: "sendblue_error" } };
  }
}
