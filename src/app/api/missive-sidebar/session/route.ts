// POST /api/missive-sidebar/session — exchange the iframe fragment token for a
// 12h derived-key sidebar JWT. Rate-limited per IP (20 failures / 10 minutes,
// per serverless instance) to slow brute force on the fragment token.

import { NextRequest } from "next/server";
import { exchangeSidebarToken } from "@/lib/demo-coordinator/security";
import { sidebarJson } from "@/lib/demo-coordinator/api-util";

export const dynamic = "force-dynamic";

const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 20;
const fails = new Map<string, { count: number; windowStart: number }>();

function clientIp(request: NextRequest): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = fails.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) return false;
  return entry.count >= MAX_FAILS;
}

function recordFailure(ip: string): void {
  const now = Date.now();
  const entry = fails.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    fails.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count++;
  }
  // Bound the map so a spray of spoofed IPs cannot grow it forever.
  if (fails.size > 5000) fails.clear();
}

export async function POST(request: NextRequest) {
  const ip = clientIp(request);
  if (rateLimited(ip)) {
    return sidebarJson({ error: "rate_limited" }, { status: 429 });
  }
  let auth: unknown;
  try {
    const body = await request.json();
    auth = (body as { auth?: unknown })?.auth;
  } catch {
    auth = null;
  }
  const result = await exchangeSidebarToken(typeof auth === "string" ? auth : null);
  if (!result.ok) {
    recordFailure(ip);
    return sidebarJson({ error: result.error }, { status: result.status });
  }
  return sidebarJson({ jwt: result.jwt, expiresInHours: 12 });
}
