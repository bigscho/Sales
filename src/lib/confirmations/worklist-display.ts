// Display-only union of the confirmations worklists with the live calendar.
// buildT1Worklist() / buildDayOfWorklist() stay 100% untouched — they feed the
// auto-texting crons. These wrappers are used EXCLUSIVELY by
// GET /api/confirmations so the page also shows live-only demos (active
// Calendly/GCal events with no live DB row, e.g. a superseded booking whose
// event is still on) for CALLING — such rows are never sendable.

import {
  buildT1Worklist,
  buildDayOfWorklist,
  type WorklistRow,
} from "./worklist";
import { firstNameOf, formatDemoTime } from "./copy";
import { etDateString, shiftYmd } from "@/lib/demo-coordinator/et-days";
import { listLiveDemos, type LiveDemoDisplay } from "@/lib/demo-coordinator/live-sync";

export interface DisplayWorklistRow extends WorklistRow {
  /** "db" = real worklist row; "live" = live-calendar-only, display/calling only. */
  rowSource: "db" | "live";
  /** Display-only badge when the live calendar disagrees with the DB row. */
  liveBadge?: "moved" | "canceled" | null;
}

export interface DisplayWorklist {
  rows: DisplayWorklistRow[];
  liveSyncError: string | null;
}

/** Pure merge so test fixtures can cover every case offline. */
export function mergeWorklistWithLive(
  dbRows: WorklistRow[],
  live: LiveDemoDisplay[]
): DisplayWorklistRow[] {
  const byBookingId = new Map<string, DisplayWorklistRow>();
  const rows: DisplayWorklistRow[] = dbRows.map((r) => ({
    ...r,
    rowSource: "db" as const,
    liveBadge: null,
  }));
  for (const row of rows) byBookingId.set(row.bookingId, row);
  const dbEmails = new Set(
    dbRows.map((r) => r.prospectEmail?.toLowerCase()).filter((e): e is string => !!e)
  );

  for (const item of live) {
    const dbRow = item.bookingId ? byBookingId.get(item.bookingId) : undefined;
    if (dbRow) {
      // Display-only badge; never changes sendability or the DB row.
      if (item.movedFrom) dbRow.liveBadge = "moved";
      else if (item.statusMismatch) dbRow.liveBadge = "canceled";
      continue;
    }
    // Known by email = same meeting arriving under another key; skip.
    if (item.prospectEmail && dbEmails.has(item.prospectEmail.toLowerCase())) continue;
    // Terminal DB state = not a live demo to call about.
    if (item.demoStatus && ["cancelled", "showed", "no_show"].includes(item.demoStatus)) continue;

    rows.push({
      bookingId: item.bookingId ?? item.sourceKey,
      prospectName: item.prospectName,
      prospectFirstName: firstNameOf(item.prospectName),
      prospectPhone: item.prospectPhone,
      prospectEmail: item.prospectEmail,
      demoDate: item.demoDate,
      demoTimeLabel: formatDemoTime(
        new Date(item.demoDate),
        item.prospectTimezone,
        item.prospectPhone
      ),
      prospectTimezone: item.prospectTimezone,
      closerName: item.closerName,
      setterName: null,
      inviteStatus: item.inviteStatus,
      caseType: "area",
      addressVariable: item.addressKind === "listing" ? item.listingAddress : null,
      addressSource: item.addressKind === "listing" ? "calendly" : "none",
      ambiguous: false,
      emailCount: null,
      body: "",
      groupId: item.groupId,
      sendable: false, // live-only rows are for CALLING, never auto-texted
      skipReason: null,
      blockReason: "live_only",
      sendStatus: "not_sent",
      sentDryRun: false,
      sentAt: null,
      rowSource: "live",
      liveBadge: item.dbMismatch ? null : undefined,
    });
  }
  return rows;
}

export async function buildT1WorklistForDisplay(): Promise<DisplayWorklist> {
  const dbRows = await buildT1Worklist();
  const tomorrow = shiftYmd(etDateString(new Date()), 1);
  const live = await listLiveDemos(tomorrow);
  return { rows: mergeWorklistWithLive(dbRows, live.items), liveSyncError: live.liveSyncError };
}

export async function buildDayOfWorklistForDisplay(): Promise<DisplayWorklist> {
  const dbRows = await buildDayOfWorklist();
  const today = etDateString(new Date());
  const live = await listLiveDemos(today);
  // Day-of lists only upcoming demos; apply the same bar to live-only rows.
  const now = Date.now();
  const upcoming = live.items.filter((i) => new Date(i.demoDate).getTime() > now);
  return { rows: mergeWorklistWithLive(dbRows, upcoming), liveSyncError: live.liveSyncError };
}
