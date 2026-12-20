// GET /api/missive-sidebar/search?q= — manual-add picker over live demos today
// through +7 ET days (name, digits-only phone, email, listing address).

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { searchUpcomingDemos } from "@/lib/demo-coordinator/sidebar-data";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;
  const q = (request.nextUrl.searchParams.get("q") || "").trim();
  if (q.length < 2) return sidebarJson({ results: [] });
  try {
    const results = await searchUpcomingDemos(q);
    return sidebarJson({ results });
  } catch (err) {
    console.error("sidebar search failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
