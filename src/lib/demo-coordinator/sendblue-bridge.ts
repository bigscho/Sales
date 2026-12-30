// SendBlue → Missive bridge processor. Called from the SendBlue webhook AFTER
// all existing behavior (group upsert, origination, opt-outs) has run, inside a
// try/catch + timeout so a Missive or migration failure can never change the
// webhook's response. Dependency-injected so every guard is offline-testable.

import { isCurrentCoordinatorDay } from "./et-days";
import { detectRescheduleIntent } from "./intent";
import { isPromoText } from "./promo-filter";
import {
  coerceContent,
  contentHash,
  fallbackHandle,
  textToMissiveHtml,
  INBOUND_CONTENT_CAP,
  WEBHOOK_BODY_CAP,
} from "./text";
import type { PostMessageResult } from "@/lib/missive";
import {
  formatInboundSenderName,
  formatSendblueThreadTitle,
} from "./thread-title";
import { miaInboxLabelId, sameDayRescheduleLabelIds, uniqueLabelIds } from "./missive-labels";
import type { TextRoute } from "./text-routing";

/** Echo race window: SendBlue may echo our own send before the Missive webhook
 * stored the returned handle. Same group + same contentHash within this window
 * is our own message bouncing back. */
export const ECHO_WINDOW_MS = 2 * 60 * 1000;

export interface SendbluePayloadLike {
  group_id?: string | null;
  to_number?: string | null;
  from_number?: string | number | null;
  number?: string | number | null;
  is_outbound?: boolean;
  content?: unknown;
  message_handle?: string | null;
  status?: string | null;
  is_reaction?: boolean;
  media_url?: string | null;
  date_sent?: string | null;
}

export interface OutboundSendRow {
  id: string;
  sendblueMessageHandle: string | null;
}

export interface BridgeDeps {
  enabled(): boolean;
  now(): Date;
  db: {
    /** Primary echo guard: an outbound send we initiated with this handle. */
    findOutboundByHandle(handle: string): Promise<OutboundSendRow | null>;
    /** Race-window echo guard: pending/sent outbound with this contentHash since `since`. */
    findRecentOutboundByContent(
      groupId: string,
      hash: string,
      since: Date
    ): Promise<OutboundSendRow | null>;
    backfillOutboundHandle(id: string, handle: string): Promise<void>;
    /** Atomic create of MissiveForwardedMessage; "duplicate" on P2002. */
    claimForwarded(
      handle: string,
      groupId: string,
      direction: "inbound" | "outbound"
    ): Promise<"claimed" | "duplicate">;
    /** Release the claim after a failed post so a webhook retry can succeed. */
    releaseForwarded(handle: string): Promise<void>;
    /** Serialize first-message conversation creation; returns the known Missive id. */
    upsertConversation(groupId: string, route: TextRoute): Promise<{ missiveConversationId: string | null }>;
    saveConversationId(groupId: string, conversationId: string): Promise<void>;
  };
  /** True when the group is tied to a demo booking or coordinator item. */
  isDemoLinked(groupId: string): Promise<boolean>;
  route(groupId: string, message: SendbluePayloadLike): Promise<TextRoute | null>;
  /** Prospect display name + subject + day labels for a (possibly new) thread. */
  threadMeta(groupId: string): Promise<{
    fromName: string | null;
    prospectPhone?: string | null;
    closerName?: string | null;
    subject: string | null;
    labelIds: string[];
  }>;
  post(opts: {
    groupId: string;
    fromName: string;
    fromId: string;
    bodyHtml: string;
    externalId: string;
    outbound: boolean;
    deliveredAt?: number;
    conversationId?: string | null;
    conversationSubject?: string | null;
    addSharedLabels?: string[];
  }): Promise<PostMessageResult>;
  /** Persist before posting. A false result means the item was already rebooked. */
  onRescheduleIntent(
    intent: "cancel" | "reschedule",
    groupId: string,
    conversationId: string | null,
    inboundAt?: Date
  ): Promise<boolean | void>;
}

export interface BridgeResult {
  action:
    | "disabled"
    | "no_group"
    | "too_large"
    | "internal_skipped"
    | "not_demo_skipped"
    | "empty_skipped"
    | "promo_skipped"
    | "outbound_error_skipped"
    | "echo_skipped"
    | "duplicate"
    | "forwarded"
    | "post_failed";
  intent?: "cancel" | "reschedule" | null;
}

export async function processSendblueForMissive(
  body: SendbluePayloadLike,
  ctx: { internal: boolean },
  deps: BridgeDeps
): Promise<BridgeResult> {
  if (!deps.enabled()) return { action: "disabled" };
  const groupId = body.group_id;
  if (!groupId) return { action: "no_group" };

  // Size guard on the parsed payload (the route owns raw parsing and must not change).
  try {
    if (JSON.stringify(body).length > WEBHOOK_BODY_CAP) return { action: "too_large" };
  } catch {
    return { action: "too_large" };
  }

  // A brand-new coaching group must never be forwarded on its first message:
  // ctx.internal is the classification computed in THIS request, not a stale row.
  if (ctx.internal) return { action: "internal_skipped" };

  // Existing-client and other non-demo chats stay out of Missive.
  if (!(await deps.isDemoLinked(groupId))) return { action: "not_demo_skipped" };

  const content = coerceContent(body.content, INBOUND_CONTENT_CAP);
  const mediaUrl = typeof body.media_url === "string" ? body.media_url : null;
  if (!content.trim() && !mediaUrl) return { action: "empty_skipped" };

  // Promo copy and promo alerts stay out, on the live and catch-up paths alike.
  if (isPromoText(content)) return { action: "promo_skipped" };

  const isOutbound = body.is_outbound === true;
  const isReaction = body.is_reaction === true;

  // A failed outbound must not show in Missive as delivered.
  if (isOutbound && body.status === "ERROR") return { action: "outbound_error_skipped" };

  // Echo loop guard — our own Missive-initiated send bouncing back from SendBlue.
  if (isOutbound) {
    if (body.message_handle) {
      const byHandle = await deps.db.findOutboundByHandle(body.message_handle);
      if (byHandle) return { action: "echo_skipped" };
    }
    if (content.trim()) {
      const hash = contentHash(content);
      const since = new Date(deps.now().getTime() - ECHO_WINDOW_MS);
      const byContent = await deps.db.findRecentOutboundByContent(groupId, hash, since);
      if (byContent) {
        if (body.message_handle && !byContent.sendblueMessageHandle) {
          await deps.db.backfillOutboundHandle(byContent.id, body.message_handle);
        }
        return { action: "echo_skipped" };
      }
    }
  }

  const decision = await deps.route(groupId, body);
  if (!decision) return { action: "not_demo_skipped" };
  const now = deps.now();
  const sent = body.date_sent ? new Date(body.date_sent) : now;
  // History may fill a day roster, but only today's requests can create work.
  const route = isOutbound || isReaction || !isCurrentCoordinatorDay(sent, now) ? "context" : decision;

  // Atomic per-message dedupe (webhook retries, double deliveries).
  const fromNumber = body.from_number ?? body.number;
  const handle =
    (typeof body.message_handle === "string" && body.message_handle) ||
    fallbackHandle({
      groupId,
      dateSent: body.date_sent ?? null,
      content,
      mediaUrl,
      fromNumber: fromNumber == null ? null : String(fromNumber),
    });
  const direction = isOutbound ? "outbound" : "inbound";
  const claim = await deps.db.claimForwarded(handle, groupId, direction);
  if (claim === "duplicate") return { action: "duplicate" };

  let conversationId: string | null;
  let posted: PostMessageResult;
  const intent = route === "request" ? detectRescheduleIntent(content) ?? "reschedule" : null;
  try {
    const conversation = await deps.db.upsertConversation(groupId, route);
    conversationId = conversation.missiveConversationId;
    // A message claim is permanent after a successful POST. Persist the
    // idempotent day item first so a transient write failure can be retried.
    const open = intent && await deps.onRescheduleIntent(intent, groupId, conversationId, body.date_sent ? sent : undefined) !== false;
    const meta = await deps.threadMeta(groupId);
    const fromId = fromNumber == null ? groupId : String(fromNumber);
    const fromName = isOutbound
      ? "Grassfed SendBlue"
      : formatInboundSenderName(fromId, {
          prospectName: meta.fromName,
          prospectPhone: meta.prospectPhone,
          closerName: meta.closerName,
        });
    const conversationSubject = meta.subject || formatSendblueThreadTitle(meta.fromName);
    // Add both action labels in the same request, including on a new
    // conversation where Missive can return an empty 201 response.
    const labels = uniqueLabelIds([
      ...(conversationId ? [] : meta.labelIds),
      ...(open ? sameDayRescheduleLabelIds() : []),
      open ? miaInboxLabelId() : undefined,
    ]);
    posted = await deps.post({
      groupId,
      fromName,
      fromId,
      bodyHtml: textToMissiveHtml(content, mediaUrl),
      externalId: handle,
      outbound: isOutbound,
      deliveredAt: body.date_sent && Number.isFinite(+sent)
        ? Math.floor(+sent / 1000)
        : undefined,
      conversationId,
      conversationSubject,
      addSharedLabels: labels.length ? labels : undefined,
    });
    if (!posted.ok) throw new Error(`missive_post_${posted.status}`);
  } catch (err) {
    // Free the dedupe row so SendBlue's retry can forward this message later.
    await deps.db.releaseForwarded(handle);
    console.error(
      "missive bridge post failed:",
      err instanceof Error ? err.message : "error"
    );
    return { action: "post_failed" };
  }

  if (posted.conversationId && posted.conversationId !== conversationId) {
    try {
      await deps.db.saveConversationId(groupId, posted.conversationId);
    } catch {
      // The refresh can discover it by handle. Reposting would duplicate it.
      console.error("missive bridge mapping deferred");
    }
  }

  return { action: "forwarded", intent };
}
