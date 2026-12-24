import { NextRequest, NextResponse } from "next/server";
import { readinessMetrics } from "@/lib/confirmations/worklist";
import {
  buildT1WorklistForDisplay,
  buildDayOfWorklistForDisplay,
} from "@/lib/confirmations/worklist-display";
import { isLive } from "@/lib/sendblue";
import { rejectBot } from "@/lib/botid";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// GET /api/confirmations?view=t1|dayof — the Confirmations page worklist.
// Display-only union with the live calendar (worklist-display.ts): live-only
// rows appear for calling with sendable: false / blockReason: "live_only".
// The auto-texting crons still use buildT1Worklist/buildDayOfWorklist directly
// and are untouched by the live overlay.
export async function GET(request: NextRequest) {
  const botBlock = await rejectBot();
  if (botBlock) return botBlock;
  const view = request.nextUrl.searchParams.get("view") || "t1";
  const [display, readiness] = await Promise.all([
    view === "dayof" ? buildDayOfWorklistForDisplay() : buildT1WorklistForDisplay(),
    readinessMetrics(14),
  ]);
  return NextResponse.json({
    view,
    rows: display.rows,
    liveSyncError: display.liveSyncError,
    readiness,
    live: isLive(),
  });
}
