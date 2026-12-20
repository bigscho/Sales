// GET /api/missive-sidebar/reschedules — today's same-day reschedule queue
// (open + rebooked) with auto-suggested rebookings. Items are keyed to today
// ET, so yesterday's queue clears itself at midnight with no deletion.

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { getReschedulesPayload } from "@/lib/demo-coordinator/sidebar-data";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;
  try {
    const payload = await getReschedulesPayload();
    return sidebarJson(payload as unknown as Record<string, unknown>);
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("sidebar reschedules failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
