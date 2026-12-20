// Shared response/auth plumbing for /api/missive-sidebar/*. Every route here
// verifies its own auth — middleware skips any path containing a dot, so it is
// never a safety net for these APIs.

import { NextRequest, NextResponse } from "next/server";
import { verifyCronBearer, verifySidebarAuth } from "./security";

/** JSON response with no-store + no-referrer on every sidebar surface. */
export function sidebarJson(
  body: Record<string, unknown>,
  init?: { status?: number }
): NextResponse {
  const res = NextResponse.json(body, { status: init?.status ?? 200 });
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}

/** Returns a 401 response, or null when the request is authenticated. */
export async function requireSidebarAuth(request: NextRequest): Promise<NextResponse | null> {
  const auth = await verifySidebarAuth(request);
  if (!auth.ok) return sidebarJson({ error: "unauthorized" }, { status: 401 });
  return null;
}

/** Bearer CRON_SECRET gate for the refresh cron + health check. Fails closed. */
export function requireCronAuth(request: NextRequest): NextResponse | null {
  if (!verifyCronBearer(request)) {
    return sidebarJson({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}
