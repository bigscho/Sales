import { NextRequest, NextResponse } from "next/server";
import { verifySolomonLinkAuth } from "./solomon-link";
import { solomonExperimentEnabled } from "./solomon-experiment";

export function solomonJson(body: Record<string, unknown>, init?: { status?: number }): NextResponse {
  const res = NextResponse.json(body, { status: init?.status ?? 200 });
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}

export async function requireSolomonLinkAuth(request: NextRequest): Promise<NextResponse | null> {
  if (!solomonExperimentEnabled()) {
    return solomonJson({ error: "experiment_off" }, { status: 403 });
  }
  if (!(await verifySolomonLinkAuth(request))) {
    return solomonJson({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}
