import { NextRequest, NextResponse } from "next/server";
import { buildT1Worklist, readinessMetrics } from "@/lib/confirmations/worklist";
import { sendConfirmation } from "@/lib/confirmations/send";
import { isLive } from "@/lib/sendblue";
import { isCleanSingleAddress } from "@/lib/confirmations/copy";
import { authorizeScheduler, easternHour, isT1ScheduleSlot, t1AutoEnabled } from "@/lib/confirmations/guards";

// Day-before confirmations. Vercel Cron calls GET. The schedule is two UTC
// hours (`0 18 * * *` and `0 19 * * *`) because cron has no Eastern zone:
// 18:00 UTC is 2 PM EDT, 19:00 UTC is 2 PM EST. This handler runs the send
// only when the Eastern hour is 14, so the other invocation returns without
// reading bookings or texting anyone.
//
// When CRON_SECRET is set, Vercel sends `Authorization: Bearer $CRON_SECRET`.
// POST with the same header still runs this handler. A link preview does not
// send the header. Missing secret fails closed. authorizeScheduler is the
// same check the day-of and reconnect crons use.
//
// Auto-send stays off unless CONFIRMATIONS_AUTO_SEND is exactly "true".
// When it is on, every sendable row goes out — a clean single Calendly
// address uses the address-specific text, and every other row uses the
// generic fallback already rendered onto the worklist. There is no rep
// nudge. SENDBLUE_LIVE remains the master kill switch inside
// sendConfirmation. Quiet hours, one text per demo, and cancelled /
// rescheduled / opted-out skips stay in the worklist and sendConfirmation.
export async function runT1Cron(request: NextRequest, now = new Date()) {
  const auth = authorizeScheduler(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  if (!isT1ScheduleSlot(now)) {
    return NextResponse.json({
      ran: false,
      reason: "outside_2pm_et",
      etHour: easternHour(now),
    });
  }

  const rows = await buildT1Worklist();
  const autoEnabled = t1AutoEnabled();

  const sendableRows = rows.filter((r) => r.sendable);
  const addressSpecific = sendableRows.filter((r) => isCleanSingleAddress(r)).length;
  const generic = sendableRows.length - addressSpecific;
  const noGroup = rows.filter((r) => r.blockReason === "no_group");
  const skipped = rows.filter((r) => r.skipReason);

  let autoSent = 0;
  let autoFailed = 0;
  let autoDeferred = 0;
  let autoSkipped = 0;
  if (autoEnabled) {
    for (const row of sendableRows) {
      const res = await sendConfirmation(row, "t1", { autoSent: true });
      if (res.status === "sent") autoSent++;
      else if (res.status === "deferred") autoDeferred++;
      else if (res.status === "skipped") autoSkipped++;
      else autoFailed++;
    }
  }

  const readiness = await readinessMetrics(14);

  return NextResponse.json({
    ran: true,
    total: rows.length,
    sendable: sendableRows.length,
    autoEnabled,
    autoSent,
    autoFailed,
    autoDeferred,
    autoSkipped,
    addressSpecific,
    generic,
    noGroup: noGroup.length,
    skipped: skipped.length,
    nudged: "none",
    readiness,
    live: isLive(),
  });
}
