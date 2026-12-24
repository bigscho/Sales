import { NextRequest, NextResponse } from "next/server";
import { buildT1Worklist, buildDayOfWorklist } from "@/lib/confirmations/worklist";
import { sendConfirmation, type SendOutcome } from "@/lib/confirmations/send";
import { getSession } from "@/lib/auth";
import { rejectBot } from "@/lib/botid";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// POST /api/confirmations/send
// { touchpoint: "t1" | "day_of", items: [{ bookingId, body? }] }
// body present and different from the rendered default = rep edited it (tracked).
// Rows are re-derived server-side at send time — the client can't send to a
// booking that's no longer sendable (rescheduled/cancelled since page load).
export async function POST(request: NextRequest) {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }
  const payload = await request.json();
  const touchpoint: "t1" | "day_of" = payload.touchpoint === "day_of" ? "day_of" : "t1";
  const items: Array<{ bookingId: string; body?: string }> = payload.items || [];
  if (!items.length) {
    return NextResponse.json({ error: "No items" }, { status: 400 });
  }

  // Recompute the worklist NOW — suppression is checked at send time, not page load.
  const rows = touchpoint === "day_of" ? await buildDayOfWorklist() : await buildT1Worklist();
  const byId = new Map(rows.map((r) => [r.bookingId, r]));

  const results: SendOutcome[] = [];
  for (const item of items) {
    const row = byId.get(item.bookingId);
    if (!row) {
      results.push({ bookingId: item.bookingId, status: "skipped", dryRun: true, error: "not_in_worklist" });
      continue;
    }
    if (!row.sendable) {
      results.push({
        bookingId: item.bookingId,
        status: "skipped",
        dryRun: true,
        error: row.skipReason || row.blockReason || "not_sendable",
      });
      continue;
    }
    results.push(
      await sendConfirmation(row, touchpoint, {
        editedBody: item.body,
        approvedBy: session?.memberId,
        autoSent: false,
      })
    );
  }

  const sent = results.filter((r) => r.status === "sent").length;
  const deferred = results.filter((r) => r.status === "deferred").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  return NextResponse.json({ results, sent, deferred, skipped, total: items.length });
}
