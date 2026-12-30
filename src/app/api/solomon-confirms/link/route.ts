// GET /api/solomon-confirms/link — admin session only (Settings button).
// A Solomon-link JWT is not an admin session and cannot fetch this.

import { NextRequest } from "next/server";
import { getSession } from "@/lib/auth";
import { solomonLinkToken } from "@/lib/demo-coordinator/solomon-link";
import { solomonExperimentEnabled } from "@/lib/demo-coordinator/solomon-experiment";
import { solomonJson } from "@/lib/demo-coordinator/solomon-api";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return solomonJson({ error: "unauthorized" }, { status: 401 });
  if (!solomonExperimentEnabled()) return solomonJson({ error: "experiment_off" }, { status: 403 });
  const token = solomonLinkToken();
  if (!token) return solomonJson({ error: "not_configured" }, { status: 503 });
  const origin = request.nextUrl.origin;
  return solomonJson({ url: `${origin}/solomon-confirms#auth=${token}` });
}
