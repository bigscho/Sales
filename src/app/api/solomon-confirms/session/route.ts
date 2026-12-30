// POST /api/solomon-confirms/session — exchange the #auth= fragment for a
// scoped JWT. Rate-limited per IP. Fails closed when the experiment is off.

import { NextRequest } from "next/server";
import { exchangeSolomonLinkToken } from "@/lib/demo-coordinator/solomon-link";
import { solomonJson } from "@/lib/demo-coordinator/solomon-api";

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
  if (!entry || now - entry.windowStart > WINDOW_MS) fails.set(ip, { count: 1, windowStart: now });
  else entry.count++;
  if (fails.size > 5000) fails.clear();
}

export async function POST(request: NextRequest) {
  const ip = clientIp(request);
  if (rateLimited(ip)) return solomonJson({ error: "rate_limited" }, { status: 429 });
  let auth: unknown;
  try {
    auth = ((await request.json()) as { auth?: unknown })?.auth;
  } catch {
    auth = null;
  }
  const result = await exchangeSolomonLinkToken(typeof auth === "string" ? auth : null);
  if (!result.ok) {
    recordFailure(ip);
    return solomonJson({ error: result.error }, { status: result.status });
  }
  return solomonJson({ jwt: result.jwt });
}
