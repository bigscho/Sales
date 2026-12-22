// POST /api/missive-sidebar/find-chat { groupId } — kept as a compatibility
// alias for Open Chat. Resolves, discovers, or creates the Missive conversation.

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";
import { openChatForSidebar } from "@/lib/demo-coordinator/open-chat-prod";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  let groupId: unknown;
  try {
    groupId = ((await request.json()) as { groupId?: unknown })?.groupId;
  } catch {
    groupId = null;
  }
  if (typeof groupId !== "string" || !groupId) {
    return sidebarJson({ error: "missing_group_id" }, { status: 400 });
  }

  try {
    const result = await openChatForSidebar({ groupId });
    if (!result.found) {
      const reason = result.reason || "unavailable";
      console.error("find-chat unresolved:", { reason, groupId });
      return sidebarJson({ found: false, reason });
    }
    return sidebarJson({ found: true, conversationId: result.conversationId });
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("find-chat failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
