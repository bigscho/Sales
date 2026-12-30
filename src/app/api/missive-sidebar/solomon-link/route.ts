// GET /api/missive-sidebar/solomon-link — sidebar-auth only. Returns the
// private Solomon URL. A Solomon-link JWT cannot call this route.

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { solomonLinkToken } from "@/lib/demo-coordinator/solomon-link";
import { solomonExperimentEnabled } from "@/lib/demo-coordinator/solomon-experiment";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;
  if (!solomonExperimentEnabled()) return sidebarJson({ error: "experiment_off" }, { status: 403 });
  const token = solomonLinkToken();
  if (!token) return sidebarJson({ error: "not_configured" }, { status: 503 });
  return sidebarJson({ url: `${request.nextUrl.origin}/solomon-confirms#auth=${token}` });
}
