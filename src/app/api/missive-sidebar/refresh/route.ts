// GET /api/missive-sidebar/refresh — Vercel cron (*/10) behind Bearer
// CRON_SECRET (fail closed). Refreshes live demos, upserts Next Demo Day
// confirm items, mirrors Calendly cancels, and syncs Missive shared labels.

import { NextRequest } from "next/server";
import { requireCronAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { runBridgeCatchup } from "@/lib/demo-coordinator/bridge-prod";
import { refreshCoordinator } from "@/lib/demo-coordinator/refresh";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;
  try {
    // Before the refresh so new threads get their labels in the same run.
    const catchup = await runBridgeCatchup();
    const result = await refreshCoordinator();
    return sidebarJson({ ok: true, ...result, catchup });
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ ok: false, error: "migration_pending" }, { status: 200 });
    }
    console.error("coordinator refresh failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ ok: false, error: "refresh_failed" }, { status: 500 });
  }
}
