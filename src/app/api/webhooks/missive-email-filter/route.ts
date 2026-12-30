// POST /api/webhooks/missive-email-filter — Missive Incoming Email Rule target.
// HMAC matches /api/webhooks/missive. Default is dry-run until
// MISSIVE_EMAIL_FILTER_ENABLED=true. Fail-safe: errors acknowledge without
// routing so a lookup blip never dumps client mail onto Mia. Live mode is
// label-only: matched demo mail gets the Demo Emails shared label. Rejected
// mail is logged and left untouched. This webhook NEVER closes or archives
// any conversation in Missive (closing would sync Archive back to Gmail).

import { NextRequest, NextResponse } from "next/server";
import { verifyMissiveSignature } from "@/lib/demo-coordinator/missive-webhook";
import {
  applyEmailFilterMutations,
  decideEmailFilter,
  emailFilterAiKey,
  emailFilterEnabled,
  emailFilterPayloadDiagnostics,
  parseIncomingEmailPayload,
} from "@/lib/demo-coordinator/email-filter";
import {
  classifyUnknownEmail,
  enrichEmailFromMissive,
  prodEmailFilterLookups,
} from "@/lib/demo-coordinator/email-filter-prod";
import { setConversationLabelsBatch } from "@/lib/missive";
import { emailLabelsFor } from "@/lib/demo-coordinator/email-lifecycle";
import { rememberEmail, markEmailApplied } from "@/lib/demo-coordinator/email-lifecycle-prod";
import { demoEmailRouteLabelIds } from "@/lib/demo-coordinator/missive-labels";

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
    console.info("missive email filter skipped", {
      reason: "bad_json",
      bodyLength: rawBody.length,
    });
    return json({ ok: true, skipped: true, reason: "bad_json" });
  }

  const email = parseIncomingEmailPayload(parsed);
  if (!email) {
    console.info("missive email filter skipped", {
      reason: "unrecognized_payload",
      ...emailFilterPayloadDiagnostics(parsed),
    });
    return json({ ok: true, skipped: true, reason: "unrecognized_payload" });
  }

  try {
    const enriched = await enrichEmailFromMissive(email);
    const aiEnabled = !!emailFilterAiKey();
    const decision = await decideEmailFilter(enriched, prodEmailFilterLookups(), {
      classifyUnknown: aiEnabled ? (msg, demo, previous) => classifyUnknownEmail(msg, process.env, demo, previous) : undefined,
    });

    const live = emailFilterEnabled();
    const record = live && demoEmailRouteLabelIds().length ? await rememberEmail(enriched, decision) : null;
    const labelIds = emailLabelsFor(record ?? {
      receivedAt: enriched.receivedAt ?? new Date(), kind: decision.kind ?? "rejected",
    }, new Date());
    const applied = await applyEmailFilterMutations({
      live,
      decision,
      email: enriched,
      labelIds,
      mutations: {
        async label(conversationId, labelIds) {
          if (!record || (record.noticeTime && +record.noticeTime !== +record.demoDate)) return false;
          const results = await setConversationLabelsBatch([
            { id: conversationId, addSharedLabels: labelIds },
          ]);
          if (!results[0]?.ok) return false;
          await markEmailApplied(conversationId, record.messageId, true);
          return true;
        },
      },
    });

    console.info("missive email filter decision", {
      action: decision.action,
      reason: decision.reason,
      labeled: applied.labeled,
      disposition: applied.disposition,
      dryRun: !live,
      unifiedInbox: labelIds.includes(process.env.MISSIVE_LABEL_MIA_INBOX_ID || ""),
      conversationId: enriched.conversationId,
      demoKey: decision.demo?.key,
      hasMessageId: !!enriched.messageId,
    });

    return json({
      ok: true,
      dryRun: !live,
      action: live ? decision.action : "dry_run",
      decision: decision.action,
      reason: decision.reason,
      labeled: applied.labeled,
      disposition: applied.disposition,
    });
  } catch (err) {
    console.error(
      "missive email filter error:",
      err instanceof Error ? err.message : "error"
    );
    // Fail-open: never mutate Missive on unexpected errors.
    return json({
      ok: true,
      dryRun: !emailFilterEnabled(),
      action: "skip",
      reason: "fail_safe",
      labeled: false,
    });
  }
}

export async function GET() {
  return json({
    status: "ok",
    webhook: "missive-email-filter",
    enabled: emailFilterEnabled(),
  });
}
