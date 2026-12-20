// GET /api/missive-sidebar/demos?day=next|today|YYYY-MM-DD — live merged demos
// + coordinator state for one ET day. Default is the smart Next Demo Day.

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { resolveDayParam, getDemosPayload } from "@/lib/demo-coordinator/sidebar-data";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;
  try {
    const now = new Date();
    const day = await resolveDayParam(request.nextUrl.searchParams.get("day"), now);
    const payload = await getDemosPayload(day.ymd, day, now);
    return sidebarJson(payload as unknown as Record<string, unknown>);
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("sidebar demos failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
