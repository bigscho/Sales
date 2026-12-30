// GET /api/solomon-confirms/demos — Solomon's today + next demo day only.
// Same coordinator data as Mia's sidebar, filtered server-side.

import { NextRequest } from "next/server";
import { requireSolomonLinkAuth, solomonJson } from "@/lib/demo-coordinator/solomon-api";
import { getDemosPayload, resolveDayParam } from "@/lib/demo-coordinator/sidebar-data";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";
import { partitionSolomonItems } from "@/lib/demo-coordinator/solomon-experiment";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireSolomonLinkAuth(request);
  if (denied) return denied;
  try {
    const now = new Date();
    const todayMeta = await resolveDayParam("today", now);
    const nextMeta = await resolveDayParam("next", now);
    const [today, next] = await Promise.all([
      getDemosPayload(todayMeta.ymd, todayMeta, now),
      getDemosPayload(nextMeta.ymd, nextMeta, now),
    ]);
    return solomonJson({
      today: {
        day: today.day,
        items: partitionSolomonItems(today.items).solomon,
        liveSyncError: today.liveSyncError,
        fetchedAt: today.fetchedAt,
      },
      next: {
        day: next.day,
        mode: next.mode,
        skippedDays: next.skippedDays,
        items: partitionSolomonItems(next.items).solomon,
        liveSyncError: next.liveSyncError,
        fetchedAt: next.fetchedAt,
      },
    });
  } catch (err) {
    if (isMissingTableError(err)) return solomonJson({ error: "migration_pending" }, { status: 503 });
    console.error("solomon confirms load failed:", err instanceof Error ? err.message : "error");
    return solomonJson({ error: "unavailable" }, { status: 503 });
  }
}
