// GET /api/solomon-confirms/demos — Solomon's today + his next demo day.
// Same coordinator rows as Mia's sidebar, filtered server-side. The next day
// is the first upcoming day with one of his pending demos.

import { NextRequest } from "next/server";
import { requireSolomonLinkAuth, solomonJson } from "@/lib/demo-coordinator/solomon-api";
import { getSolomonConfirmsPayload } from "@/lib/demo-coordinator/solomon-confirms-data";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireSolomonLinkAuth(request);
  if (denied) return denied;
  try {
    const payload = await getSolomonConfirmsPayload(new Date());
    return solomonJson(payload as unknown as Record<string, unknown>);
  } catch (err) {
    if (isMissingTableError(err)) return solomonJson({ error: "migration_pending" }, { status: 503 });
    console.error("solomon confirms load failed:", err instanceof Error ? err.message : "error");
    return solomonJson({ error: "unavailable" }, { status: 503 });
  }
}
