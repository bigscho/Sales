// POST /api/webhooks/missive-email-filter — Missive Incoming Email Rule target.
// HMAC matches /api/webhooks/missive. Default is dry-run until
// MISSIVE_EMAIL_FILTER_ENABLED=true. Fail-safe: errors acknowledge without
// routing so a lookup blip never dumps client mail onto Mia. Live mode labels
// matched demo mail and auto-closes rejected non-demo EMAIL conversations in
// Missive only — never trash/delete, never touch Gmail, never close SendBlue.

import { NextRequest, NextResponse } from "next/server";
import { verifyMissiveSignature } from "@/lib/demo-coordinator/missive-webhook";
import {
  applyEmailFilterMutations,
  decideEmailFilter,
  emailFilterAiKey,
  emailFilterAutoCloseEnabled,
  emailFilterEnabled,
  parseIncomingEmailPayload,
} from "@/lib/demo-coordinator/email-filter";
import {
  classifyUnknownEmail,
  enrichEmailFromMissive,
  prodEmailFilterLookups,
} from "@/lib/demo-coordinator/email-filter-prod";
import { closeConversation, setConversationLabelsBatch } from "@/lib/missive";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status });
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const header =
    request.headers.get("x-hook-signature") || request.headers.get("x-missive-signature");
  if (!verifyMissiveSignature(rawBody, header, process.env.MISSIVE_WEBHOOK_SECRET)) {
    return json({ error: "unauthorized" }, 401);
  }

  // Missive rule-save validation can POST an empty or tiny body.
  if (!rawBody.trim()) {
    return json({ ok: true, validation: true });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return json({ ok: true, skipped: true, reason: "bad_json" });
  }

  const email = parseIncomingEmailPayload(parsed);
  if (!email) {
    return json({ ok: true, skipped: true, reason: "unrecognized_payload" });
  }

  try {
    const enriched = await enrichEmailFromMissive(email);
    const aiEnabled = !!emailFilterAiKey();
    const decision = await decideEmailFilter(enriched, prodEmailFilterLookups(), {
      classifyUnknown: aiEnabled ? (msg) => classifyUnknownEmail(msg) : undefined,
    });

    const live = emailFilterEnabled();
    const applied = await applyEmailFilterMutations({
      live,
      autoCloseEnabled: emailFilterAutoCloseEnabled(),
      decision,
      email: enriched,
      labelId: process.env.MISSIVE_LABEL_MIA_DEMO_EMAIL_ID,
      mutations: {
        async label(conversationId, labelId) {
          const results = await setConversationLabelsBatch([
            { id: conversationId, addSharedLabels: [labelId] },
          ]);
          return results[0]?.ok === true;
        },
        async close(conversationId) {
          const result = await closeConversation(conversationId);
          return result.ok;
        },
      },
    });

    return json({
      ok: true,
      dryRun: !live,
      action: live ? decision.action : "dry_run",
      decision: decision.action,
      reason: decision.reason,
      labeled: applied.labeled,
      closed: applied.closed,
      disposition: applied.disposition,
    });
  } catch (err) {
    console.error(
      "missive email filter error:",
      err instanceof Error ? err.message : "error"
    );
    // Fail-open: never auto-close on unexpected errors.
    return json({
      ok: true,
      dryRun: !emailFilterEnabled(),
      action: "skip",
      reason: "fail_safe",
      labeled: false,
      closed: false,
    });
  }
}

export async function GET() {
  return json({
    status: "ok",
    webhook: "missive-email-filter",
    enabled: emailFilterEnabled(),
    autoClose: emailFilterAutoCloseEnabled(),
  });
}
