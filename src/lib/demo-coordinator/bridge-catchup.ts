// Catch-up path for the SendBlue -> Missive bridge. The webhook is the only
// live trigger, so when Vercel's firewall challenges SendBlue (Dec 23, 2026)
// texts silently stop reaching Missive. This replays recent inbound group
// messages from SendBlue's history through the SAME bridge processor.
// It never calls the webhook route, so it cannot trigger an origination text.
// Duplicates are prevented by processSendblueForMissive, which claims
// MissiveForwardedMessage.sendblueHandle before posting.

import { etDateString } from "./et-days";
import { logBridgeSkip, processSendblueForMissive, type BridgeDeps, type SendbluePayloadLike } from "./sendblue-bridge";

export interface CatchupMessage extends SendbluePayloadLike {
  message_type?: string | null;
  sendblue_number?: string | null;
  opted_out?: boolean;
  participants?: unknown[] | null;
}

export interface CatchupDeps {
  now(): Date;
  listMessages(): Promise<CatchupMessage[]>;
  alreadyForwarded(handles: string[]): Promise<Set<string>>;
  /** Make sure a SendblueGroup row exists; true when the group is off-limits. */
  ensureGroup(msg: CatchupMessage): Promise<boolean>;
  bridge: BridgeDeps;
}

export interface CatchupResult {
  forwarded: number;
  failed: number;
  skipped: number;
  deferred: number;
}

const REACTION_RE = /^(Liked|Loved|Laughed at|Emphasized|Disliked|Questioned|Reacted .+ to) [“"]/;
/** Leave the newest messages to the live webhook. */
const SETTLE_MS = 2 * 60 * 1000;

export async function catchUpMissedTexts(
  deps: CatchupDeps,
  opts: { since: Date; maxPosts?: number; budgetMs?: number }
): Promise<CatchupResult> {
  const maxPosts = opts.maxPosts ?? 40;
  const budgetMs = opts.budgetMs ?? 90_000;
  const started = Date.now();
  const now = deps.now();
  const today = etDateString(now);
  const result: CatchupResult = { forwarded: 0, failed: 0, skipped: 0, deferred: 0 };

  const candidates = (await deps.listMessages())
    .filter((m) => {
      if (!m.group_id || m.is_outbound === true || !m.message_handle || !m.date_sent) return false;
      const at = new Date(m.date_sent).getTime();
      return at >= opts.since.getTime() && at <= now.getTime() - SETTLE_MS;
    })
    .sort((a, b) => new Date(a.date_sent!).getTime() - new Date(b.date_sent!).getTime());
  if (candidates.length === 0) return result;

  const done = await deps.alreadyForwarded(candidates.map((m) => m.message_handle!));
  const internalByGroup = new Map<string, boolean>();
  const linkedByGroup = new Map<string, boolean>();

  for (const m of candidates) {
    if (done.has(m.message_handle!)) continue;
    if (result.forwarded + result.failed >= maxPosts || Date.now() - started > budgetMs) {
      result.deferred++;
      continue;
    }
    const groupId = m.group_id!;
    if (!internalByGroup.has(groupId)) internalByGroup.set(groupId, await deps.ensureGroup(m));
    const internal = internalByGroup.get(groupId)!;
    if (!internal && !linkedByGroup.has(groupId)) {
      linkedByGroup.set(groupId, await deps.bridge.isDemoLinked(groupId));
    }
    if (internal || !linkedByGroup.get(groupId)) {
      logBridgeSkip(groupId, internal ? "internal_skipped" : "not_demo_linked");
      result.skipped++;
      continue;
    }
    const sameDay = etDateString(new Date(m.date_sent!)) === today;
    const text = typeof m.content === "string" ? m.content : "";
    const res = await processSendblueForMissive(
      { ...m, is_reaction: m.is_reaction === true || REACTION_RE.test(text) },
      { internal: false },
      {
        ...deps.bridge,
        isDemoLinked: async () => true,
        // Old texts must not land in today's Same-Day Reschedules queue.
        onRescheduleIntent: sameDay ? deps.bridge.onRescheduleIntent : async () => {},
      }
    );
    if (res.action === "forwarded") result.forwarded++;
    else if (res.action === "post_failed") {
      result.failed++;
      if (result.failed >= 3) break; // Missive is unhealthy; retry next run.
    } else result.skipped++;
  }
  return result;
}

/**
 * Off unless MISSIVE_CATCHUP_SINCE is set. Looks back 48h, never before that
 * instant. For a one-time backfill set MISSIVE_CATCHUP_BACKFILL=true to start
 * exactly at MISSIVE_CATCHUP_SINCE.
 */
export function catchupSince(
  now: Date,
  env: { [k: string]: string | undefined } = process.env
): { since: Date; maxMessages: number } | null {
  const floor = new Date(env.MISSIVE_CATCHUP_SINCE || "");
  if (Number.isNaN(floor.getTime())) return null;
  if (env.MISSIVE_CATCHUP_BACKFILL === "true") return { since: floor, maxMessages: 1000 };
  const rolling = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  return { since: rolling > floor ? rolling : floor, maxMessages: 300 };
}
